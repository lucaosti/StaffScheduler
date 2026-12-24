/**
 * What a user may not reach: administration for an employee, the other units for
 * a manager of one unit, and a disabled module for everyone. Each refusal is
 * checked in the interface and in the API response.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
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

test('a disabled module has no menu entry and no page, until it is enabled again', async ({ browser }) => {
  const admin = await adminPage(browser);
  const onCallEntry = (page: Page) =>
    page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'On call' });
  await expect(onCallEntry(admin)).toBeVisible();

  try {
    await admin.goto('/settings');
    await admin.getByRole('button', { name: 'Modules', exact: true }).click();
    await admin.getByRole('button', { name: 'Disable module On-Call' }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Disable', exact: true }).click();
    await expect(onCallEntry(admin)).toHaveCount(0);

    const employee = await employeePage(browser);
    const requested: string[] = [];
    employee.on('request', (request) => requested.push(new URL(request.url()).pathname));
    await employee.goto('/on-call');
    await expect(employee).toHaveURL(/\/dashboard$/);
    await expect(employee.getByRole('link', { name: 'My shifts' })).toBeVisible();
    await expect(onCallEntry(employee)).toHaveCount(0);
    expect(requested.filter((path) => path.startsWith('/api/v1/on-call'))).toEqual([]);
    expect((await employee.request.get('/api/v1/on-call/me')).status()).toBe(404);

    await admin.getByRole('button', { name: 'Enable module On-Call' }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(onCallEntry(admin)).toBeVisible();
    await employee.reload();
    await onCallEntry(employee).click();
    await expect(employee).toHaveURL(/\/on-call$/);
    expect((await employee.request.get('/api/v1/on-call/me')).status()).toBe(200);
  } finally {
    const restored = await admin.request.put('/api/v1/modules/on_call', { data: { isEnabled: true } });
    expect(restored.status()).toBe(200);
  }
});
