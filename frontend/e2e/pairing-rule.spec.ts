/**
 * Two people are kept apart: generation leaves a place empty rather than put
 * them on one shift, and fills it once the rule is deleted (#1218).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage } from './helpers';
import { addDepartment, draftShift, openShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a pairing rule decides who shares a shift', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E pairing ${id}`;
  const [first, second] = [`First-${id}`, `Second-${id}`];

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  await addEmployee(planner, first, department);
  await addEmployee(planner, second, department);
  await draftShift(planner, department, 10);
  const shift = await openShift(planner, department, 'Edit');
  await shift.getByLabel('Min Staff *').fill('2');
  await shift.getByLabel('Max Staff').fill('2');
  await shift.getByRole('button', { name: 'Update Shift' }).click();
  await expect(planner.getByText('Shift updated.')).toBeVisible();

  await planner.goto('/admin/pairings');
  await planner.getByRole('button', { name: 'Add rule' }).click();
  const form = planner.getByRole('dialog', { name: 'Add rule' });
  await form.getByLabel('First person').selectOption(`E2E ${first}`);
  await form.getByLabel('Keep apart').check();
  await form.getByLabel('Second person').selectOption(`E2E ${second}`);
  await form.getByRole('button', { name: 'Save' }).click();
  const rule = planner.getByRole('row').filter({ hasText: `E2E ${first} and E2E ${second} never share a shift` });
  await rule.getByRole('button', { name: 'Edit reason' }).click();
  const reason = planner.getByRole('dialog', { name: 'Edit reason' });
  await reason.getByLabel('Reason').fill('Same household');
  await reason.getByRole('button', { name: 'Save' }).click();
  await expect(rule).toContainText('Same household');

  /** Generates the schedule and returns the people on its shift. */
  const generate = async () => {
    await planner.goto('/schedule');
    const card = planner.locator('.card', { has: planner.getByRole('heading', { name: department, exact: true }) });
    await card.getByRole('button', { name: 'Generate' }).click();
    await planner.getByRole('dialog').getByRole('button', { name: 'Generate' }).click();
    // Both engines keep a pairing rule, so either may have run.
    await expect(planner.getByRole('alert').filter({ hasText: 'Schedule generat' })).toBeVisible({ timeout: 90_000 });
    return (await openShift(planner, department, 'Staff')).getByRole('listitem');
  };
  await expect(await generate()).toHaveCount(1);

  await planner.goto('/admin/pairings');
  await rule.getByRole('button', { name: 'Delete' }).click();
  await planner.getByRole('dialog', { name: 'Delete this rule?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(rule).toHaveCount(0);
  await expect(await generate()).toHaveCount(2);
  await planner.context().close();
});
