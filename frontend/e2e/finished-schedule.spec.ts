/**
 * A schedule that is over is archived: the work on it counts as done, and
 * nothing on it can change any more, not even from a page opened before (#1206).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, chooseDepartment, draftShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a finished schedule is archived and then refuses changes', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E archive ${id}`;
  const worker = `Worked-${id}`;

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  const account = await addEmployee(planner, worker, department);
  await draftShift(planner, department, -7);

  // The page opens on today, and this shift is in the past.
  const openShiftMenu = async (page = planner) => {
    await page.goto('/shifts');
    await chooseDepartment(page, department);
    await page.getByLabel('From', { exact: true }).fill(todayIso(-7));
    await page.locator('.card', { hasText: department }).getByRole('button', { name: 'Shift actions' }).click();
  };
  const staff = planner.getByRole('dialog');
  const person = staff.getByRole('listitem').filter({ hasText: worker });

  await openShiftMenu();
  await planner.getByRole('menuitem', { name: 'Staff' }).click();
  await assign(staff, worker);
  await person.getByRole('button', { name: 'Confirm' }).click();
  await expect(person).toContainText('confirmed');
  await publish(planner, department);

  const earlier = await planner.context().newPage();
  await openShiftMenu(earlier);
  await earlier.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = earlier.getByRole('dialog', { name: 'Edit Shift' });
  await expect(edit.getByLabel('End Time *')).toHaveValue(/^16:30/);

  const card = planner.locator('.card', { has: planner.getByRole('heading', { name: department, exact: true }) });
  await card.getByRole('button', { name: 'Archive' }).click();
  await planner.getByRole('dialog', { name: 'Archive schedule' }).getByRole('button', { name: 'Archive' }).click();
  await expect(card.getByText('archived', { exact: true })).toBeVisible();
  await expect(card.getByRole('button')).toHaveText(['Duplicate']);

  await edit.getByLabel('End Time *').fill('18:00');
  await edit.getByRole('button', { name: 'Update Shift' }).click();
  await expect(edit.getByRole('alert')).toContainText('An archived schedule cannot be changed');

  await openShiftMenu();
  await expect(planner.getByRole('menuitem')).toHaveText(['Staff']);
  await planner.getByRole('menuitem', { name: 'Staff' }).click();
  await expect(person).toContainText('completed');
  await expect(staff.getByRole('button', { name: /Assign someone|Remove/ })).toHaveCount(0);

  const workerPage = await (await browser.newContext()).newPage();
  await login(workerPage, account.email, account.password);
  await workerPage.goto('/my-shifts');
  await workerPage.getByLabel('From', { exact: true }).fill(todayIso(-7));
  await expect(workerPage.getByRole('row').filter({ hasText: department })).toContainText('completed');

  for (const page of [planner, workerPage]) await page.context().close();
});
