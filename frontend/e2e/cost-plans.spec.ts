/**
 * An administrator sets a cost plan for a department, and the dashboard
 * compares it with what the confirmed work of this month costs (#1213).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { firstOfMonthIso, formatCurrency, toLocalDateString } from '../src/utils/format';
import { addEmployee, adminPage } from './helpers';
import { addDepartment, assign, draftShift, openShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a cost plan is compared with the cost of the month, changed and removed', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E costs ${id}`;
  const worker = `Paid-${id}`;

  const admin = await adminPage(browser);
  await addDepartment(admin, department);
  await addEmployee(admin, worker, department);
  await admin.getByRole('row').filter({ hasText: worker }).getByRole('button', { name: 'Edit employee' }).click();
  await admin.getByLabel('Hourly Rate').fill('20');
  await admin.getByRole('button', { name: 'Update Employee' }).click();
  await expect(admin.getByRole('row').filter({ hasText: worker })).toContainText('€20.00');

  await draftShift(admin, department, 0);
  const panel = await openShift(admin, department, 'Staff');
  await assign(panel, worker);
  const person = panel.getByRole('listitem').filter({ hasText: worker });
  await person.getByRole('button', { name: 'Confirm' }).click();
  await expect(person).toContainText('confirmed');

  // This month and the next, at 10 a day: only the days of this month count.
  const now = new Date();
  const daysThisMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const end = new Date(now.getFullYear(), now.getMonth() + 2, 0);
  const perDay = (amount: number) => String(amount * (daysThisMonth + end.getDate()));
  const cost = 8 * 20;
  const euros = (amount: number) => formatCurrency(amount, 'EUR');

  const row = admin.getByRole('row').filter({ hasText: department });
  const openPlans = async () => {
    await admin.goto('/settings');
    await admin.getByRole('button', { name: 'Cost Plans' }).click();
  };
  const expectOnDashboard = async (target: number, difference: string) => {
    await admin.goto('/dashboard');
    await expect(row.getByRole('cell')).toHaveText([department, euros(cost), euros(target), difference]);
  };

  await openPlans();
  await admin.getByLabel('Department', { exact: true }).selectOption(department);
  await admin.getByLabel('Start date').fill(firstOfMonthIso());
  await admin.getByLabel('End date').fill(toLocalDateString(end));
  await admin.getByLabel('Target amount').fill(perDay(10));
  await admin.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(admin.getByRole('status').filter({ hasText: 'Cost plan created.' })).toBeVisible();
  await expectOnDashboard(10 * daysThisMonth, `${euros(10 * daysThisMonth - cost)} under target`);

  await openPlans();
  await row.getByRole('button', { name: 'Edit' }).click();
  await admin.getByLabel('Target amount').fill(perDay(1));
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(admin.getByRole('status').filter({ hasText: 'Cost plan updated.' })).toBeVisible();
  await expectOnDashboard(daysThisMonth, `${euros(cost - daysThisMonth)} over target`);

  await openPlans();
  admin.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'Remove' }).click();
  await expect(row).toBeHidden();
  await admin.goto('/dashboard');
  await expect(row).toContainText(euros(cost));
  await expect(row).not.toContainText('target');

  await admin.context().close();
});
