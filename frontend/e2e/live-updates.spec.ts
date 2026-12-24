/**
 * A person who has the app open learns of a new shift without reloading it, and
 * a notification they read stays read (#775).
 *
 * Only the bell updates by itself. The app has no client for the event stream,
 * so an open "My shifts" page does not: the shift is read after opening it.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, draftShift, openShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('the bell announces a new shift on an open page, and stays read', async ({ browser, page }) => {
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
  const bell = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(bell('Notifications')).toBeVisible();
  let loads = 0;
  page.on('load', () => loads++);

  await assign(panel, person);
  await expect(bell('Notifications (1 unread)')).toBeVisible({ timeout: 40_000 }); // it asks every 30 seconds
  await bell('Notifications (1 unread)').click();
  const news = page.getByRole('menuitem').filter({ hasText: 'Your shifts have changed' });
  await news.click();
  await expect(page).toHaveURL(/\/my-shifts$/);
  await expect(page.getByRole('row').filter({ hasText: department })).toContainText('08:30–16:30');
  await expect(bell('Notifications')).toBeVisible();
  expect(loads).toBe(0);

  await page.reload();
  await bell('Notifications').click();
  await expect(news).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Mark all read' })).toHaveCount(0);
  await planner.context().close();
});
