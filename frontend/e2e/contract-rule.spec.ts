/**
 * An administrator raises the days off in a row a contract asks for, and the
 * planner sees that a schedule no longer gives them, and to whom (#1039).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage } from './helpers';
import { addDepartment, addShift, assign, draftShift, openShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a stricter contract shows up as a broken rule on the schedule', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E contract ${id}`;
  const worker = `Rests-${id}`;
  const daysAhead = 10;
  const [firstDay, lastDay] = [todayIso(daysAhead), todayIso(daysAhead + 6)];

  // Work on the first and on the last day of the week leaves five days off in a row.
  const admin = await adminPage(browser);
  await addDepartment(admin, department);
  await addEmployee(admin, worker, department);
  await draftShift(admin, department, daysAhead);
  await addShift(admin, department, lastDay);
  for (const day of [firstDay, lastDay]) {
    await assign(await openShift(admin, `${department} ${day}`, 'Staff'), worker);
  }

  await admin.goto('/admin/employment-contracts');
  const daysOff = admin.getByLabel('Min consecutive days off');
  await admin.getByLabel('Name', { exact: true }).fill(department);
  await daysOff.fill('5');
  await admin.getByRole('button', { name: 'Add contract' }).click();
  const contract = admin.getByRole('row').filter({ hasText: department });
  await expect(contract.getByRole('cell', { name: '5', exact: true })).toBeVisible();
  await admin.getByLabel('Person', { exact: true }).selectOption(`E2E ${worker}`);
  await admin.getByLabel('Contract', { exact: true }).selectOption(department);
  await admin.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(contract.filter({ hasText: 'still in force' })).toBeVisible();

  const planner = await admin.context().newPage();
  const card = planner.locator('.card', { has: planner.getByRole('heading', { name: department, exact: true }) });
  const openBrokenRules = async () => {
    await planner.goto('/schedule');
    await card.getByText('Soft rules this schedule breaks').click();
  };
  await openBrokenRules();
  await expect(card.getByText('No soft rule is broken.')).toBeVisible();

  // The history of the person has a row with this name, and its own button.
  await contract.filter({ hasNotText: 'still in force' }).getByRole('button', { name: 'Edit' }).click();
  await expect(daysOff).toHaveValue('5');
  await daysOff.fill('6');
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(contract.getByRole('cell', { name: '6', exact: true })).toBeVisible();

  await openBrokenRules();
  await expect(card.getByRole('listitem').filter({ hasText: worker })).toHaveText(
    `E2E ${worker}: longest break of 5 days in the week from ${firstDay}, the contract asks for 6 days off in a row`
  );
  await admin.context().close();
});
