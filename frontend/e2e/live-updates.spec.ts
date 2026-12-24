/**
 * A person who has the app open learns of a new shift within seconds, without
 * reloading it, and a notification they read stays read (#775).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, draftShift, openShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a new shift appears on the open page and in the bell, which stays read', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E live ${id}`;
  const person = `Live-${id}`;

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  const account = await addEmployee(planner, person, department);
  await draftShift(planner, department, 10);
  await publish(planner, department);
  const panel = await openShift(planner, department, 'Staff');

  await login(page, account.email, account.password);
  const stream = page.waitForResponse((response) => response.url().endsWith('/events/stream'));
  await page.goto('/my-shifts');
  await stream;
  const bell = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(bell('Notifications')).toBeVisible();
  const shift = page.getByRole('row').filter({ hasText: department });
  await expect(shift).toHaveCount(0);
  let loads = 0;
  page.on('load', () => loads++);

  await assign(panel, person);
  await expect(shift).toContainText('08:30–16:30', { timeout: 15_000 });
  await expect(bell('Notifications (1 unread)')).toBeVisible();
  await bell('Notifications (1 unread)').click();
  const news = page.getByRole('menuitem').filter({ hasText: 'Your shifts have changed' });
  await news.click();
  await expect(bell('Notifications')).toBeVisible();
  expect(loads).toBe(0);

  await page.reload();
  await bell('Notifications').click();
  await expect(news).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Mark all read' })).toHaveCount(0);
  await planner.context().close();
});
