/**
 * An employee does not see a shift while its schedule is a draft, sees it once
 * published, and is told when the planner moves it, takes it away or cancels it (#1213).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, draftShift, notice, openShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('an employee sees a shift once it is published, and is told when it changes', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E draft ${id}`;
  const person = `Drafted-${id}`;
  const daysAhead = 10;
  const date = todayIso(daysAhead);

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  const account = await addEmployee(planner, person, department);
  await draftShift(planner, department, daysAhead);
  await assign(await openShift(planner, department, 'Staff'), person);

  await login(page, account.email, account.password);
  await page.goto('/my-shifts');
  await expect(page.getByText('You have no shifts in these dates.')).toBeVisible();

  await publish(planner, department);
  await (await notice(page, `"${department}" is now available`)).click();
  await expect(page).toHaveURL(/\/my-shifts$/);
  const shift = page.getByRole('row').filter({ hasText: department });
  await expect(shift).toContainText('08:30–16:30');

  const editor = await openShift(planner, department, 'Edit');
  await editor.getByLabel('Start Time *').fill('10:00');
  await editor.getByLabel('End Time *').fill('18:00');
  await editor.getByRole('button', { name: 'Update Shift' }).click();
  await expect(planner.getByText('Shift updated.')).toBeVisible();

  await (await notice(page, `Moved: ${date} 08:30–16:30 is now ${date} 10:00–18:00`)).click();
  await expect(page).toHaveURL(/\/my-shifts$/);
  await expect(shift).toContainText('10:00–18:00');

  const panel = await openShift(planner, department, 'Staff');
  await panel.getByRole('listitem').filter({ hasText: person }).getByRole('button', { name: 'Remove' }).click();
  await expect(panel.getByText('Nobody is assigned to this shift.')).toBeVisible();

  await (await notice(page, `No longer assigned to you: ${date} 10:00–18:00`)).click();
  await expect(page.getByText('You have no shifts in these dates.')).toBeVisible();

  // Back on the shift, they are taken off it when it is cancelled.
  await planner.reload();
  await assign(planner.getByRole('dialog'), person);
  const question = await openShift(planner, department, 'Cancel shift');
  await question.getByRole('button', { name: 'Cancel shift' }).click();
  await expect(planner.locator('.card', { hasText: department })).toContainText('Cancelled');
  await page.goto('/my-shifts');
  await expect(page.getByText('You have no shifts in these dates.')).toBeVisible();
  await planner.context().close();
});
