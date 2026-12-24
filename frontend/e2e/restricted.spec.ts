/**
 * What a user may not reach: administration for an employee, and the other
 * units for a manager of one unit. Each refusal is checked in the interface and
 * in the API response.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { adminPage, employeePage, newAccountPage, rowsOf } from './helpers';

const IN_SURGERY = 'emp06@demo.staffscheduler.local';
const IN_PEDIATRICS = 'emp11@demo.staffscheduler.local';

test('an employee reaches no administration page', async ({ browser }) => {
  const page = await employeePage(browser);
  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(menu.getByRole('link', { name: 'My shifts' })).toBeVisible();
  for (const entry of ['Shifts', 'Reports', 'Roles', 'User accounts', 'Audit Log', 'Approval Flows']) {
    await expect(menu.getByRole('link', { name: entry, exact: true })).toHaveCount(0);
  }

  for (const path of ['/admin/rbac', '/admin/users', '/admin/audit-logs']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByText('You do not have permission to view that page.')).toBeVisible();
  }
  for (const path of ['roles', 'audit-logs']) {
    expect((await page.request.get(`/api/v1/${path}`)).status(), path).toBe(403);
  }
});

test('a manager of one org unit sees that unit only', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'Nothing here depends on the engine');
  const { page } = await newAccountPage(browser, 'Manager', 'Surgery');
  const admin = await adminPage(browser);

  for (const [list, field, own, foreign] of [
    ['employees?pageSize=200', 'email', IN_SURGERY, IN_PEDIATRICS],
    ['schedules', 'name', 'Surgery — Current Month [DEMO]', 'Emergency — Current Month [DEMO]'],
    ['time-off', 'reason', '[DEMO] Summer holiday', '[DEMO] Family trip'],
  ]) {
    const seen = (await rowsOf<Record<string, unknown>>(page, list)).map((row) => row[field]);
    expect(seen).toContain(own);
    expect(seen).not.toContain(foreign);

    const [path] = list.split('?');
    const other = (await rowsOf<Record<string, unknown>>(admin, list)).find((row) => row[field] === foreign)!;
    expect((await page.request.get(`/api/v1/${path}/${other.id}`)).status(), path).toBe(404);
  }

  await page.goto('/employees');
  await expect(page.getByText('Fabio Demo')).toBeVisible();
  await expect(page.getByText('Klara Demo')).toHaveCount(0);
  await page.goto('/schedule');
  await expect(page.getByRole('heading', { name: 'Surgery — Current Month [DEMO]' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Emergency — Current Month [DEMO]' })).toHaveCount(0);
});

// A disabled module still shows its menu entry until #756 lands.
test.fixme('a disabled module has no menu entry and its page is not found (#756)', () => {});
