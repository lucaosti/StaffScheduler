/**
 * The dashboard of a manager follows one shift of their unit from open to
 * staffed, confirmed and published (#1212). The unit is new, so that every
 * figure on it is exact.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, draftShift, openShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('the figures of the dashboard follow the staffing of a shift', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const unit = `E2E figures ${id}`;
  const [worker, manager] = [`Worker-${id}`, `Manager-${id}`];

  const planner = await adminPage(browser);
  await planner.goto('/org');
  await planner.getByRole('button', { name: 'New unit' }).click();
  const newUnit = planner.getByRole('dialog', { name: 'New unit' });
  await newUnit.getByLabel('Unit name').fill(unit);
  await newUnit.getByRole('button', { name: 'Save' }).click();
  await expect(newUnit).toBeHidden();
  await addDepartment(planner, unit, unit);

  await addEmployee(planner, worker, unit);
  await planner.getByRole('button', { name: 'Edit employee' }).click();
  await planner.getByLabel('Hourly Rate').fill('10');
  await planner.getByRole('button', { name: 'Update Employee' }).click();
  await expect(planner.getByRole('row').filter({ hasText: worker })).toContainText('10.00');

  const account = await addEmployee(planner, manager, unit);
  await planner.goto('/admin/rbac');
  await planner.getByRole('button', { name: 'User Role Grants' }).click();
  await planner.getByLabel('Search by name or email').fill(account.email);
  await planner.getByRole('option', { name: account.email }).click();
  await planner.getByLabel('Role *').selectOption('Manager');
  await planner.getByLabel('Scope (Org Unit)').selectOption(unit);
  await planner.getByRole('button', { name: 'Grant Role' }).click();
  await expect(planner.getByText('Role granted successfully.')).toBeVisible();

  const expectFigures = async (figures: Record<string, string | RegExp>) => {
    await page.goto('/dashboard');
    for (const [label, value] of Object.entries(figures)) {
      const card = page.locator('.card', { has: page.getByRole('heading', { name: label, exact: true }) });
      await expect(card.getByRole('heading').last(), label).toHaveText(value);
    }
  };
  const understaffed = page.getByRole('listitem').filter({ hasText: `— ${unit}` });

  await login(page, account.email, account.password);
  await expectFigures({ 'Total Employees': '2', "Today's Shifts": '0', 'Active Schedules': '0' });

  await draftShift(planner, unit, 0);
  await expectFigures({ "Today's Shifts": '1', 'Coverage Rate': '0%', 'Monthly Hours': '0' });
  await expect(understaffed).toContainText('0/1 staffed');

  // Somebody holds the shift, but may still decline it: covered, not yet hours.
  const panel = await openShift(planner, unit, 'Staff');
  await assign(panel, worker);
  // The number of approvals shows that the attention items have loaded.
  await expectFigures({ 'Coverage Rate': '100%', 'Monthly Hours': '0', 'Pending Approvals': /^\d+$/ });
  await expect(understaffed).toHaveCount(0);

  await panel.getByRole('button', { name: 'Confirm' }).click();
  await expect(panel.getByRole('listitem').filter({ hasText: worker })).toContainText('confirmed');
  await expectFigures({ 'Monthly Hours': '8', 'Monthly Cost': /^\D*80\.00$/ });
  await expect(page.getByRole('row').filter({ hasText: unit })).toContainText('80.00');

  await publish(planner, unit);
  await expectFigures({ 'Active Schedules': '1' });
  await planner.context().close();
});
