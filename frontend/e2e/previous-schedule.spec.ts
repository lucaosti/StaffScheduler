/**
 * The schedule a new period continues from is chosen in its form, and is still
 * chosen when the form opens again (#1219).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { formatDate, todayIso } from '../src/utils/format';
import { adminPage } from './helpers';
import { addDepartment, draftShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a planner chooses the schedule that comes before', async ({ browser }) => {
  const department = `E2E previous ${Date.now().toString(36)}`;
  const next = `${department} next`;
  const daysAhead = 10;

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  await draftShift(planner, department, daysAhead);
  const card = (name: string) =>
    planner.locator('.card', { has: planner.getByRole('heading', { name, exact: true }) });

  await planner.goto('/schedule');
  await card(department).getByRole('button', { name: 'Duplicate' }).click();
  const copy = planner.getByRole('dialog', { name: 'Duplicate Schedule' });
  await copy.getByLabel('Name *').fill(next);
  await copy.getByLabel('Start Date *').fill(todayIso(daysAhead + 7));
  await copy.getByLabel('End Date *').fill(todayIso(daysAhead + 13));
  await copy.getByRole('button', { name: 'Duplicate Schedule' }).click();
  await expect(copy).toBeHidden();

  const form = planner.getByRole('dialog', { name: 'Edit Schedule' });
  const previous = form.getByLabel('Previous schedule');
  const chosen = previous.locator('option:checked');
  const dates = `${formatDate(todayIso(daysAhead))} - ${formatDate(todayIso(daysAhead + 6))}`;
  const option = `${department} (${dates}, draft)`;
  await card(next).getByRole('button', { name: 'Edit' }).click();
  // A draft is never the automatic answer, so only a choice can name it.
  await expect(chosen).toHaveText('Automatic: the latest published schedule before this one');
  await previous.selectOption(option);
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();

  await planner.reload();
  await card(next).getByRole('button', { name: 'Edit' }).click();
  await expect(chosen).toHaveText(option);
  await planner.context().close();
});
