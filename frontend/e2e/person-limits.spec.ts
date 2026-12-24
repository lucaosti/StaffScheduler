/**
 * The weekly hours set for one person refuse an assignment, with the reason,
 * until they are raised (#1219).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage } from './helpers';
import { addDepartment, assign, draftShift, openShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('the limit saved for a person is the one an assignment is checked against', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E limits ${id}`;
  const worker = `Limited-${id}`;

  const admin = await adminPage(browser);
  await addDepartment(admin, department);
  await addEmployee(admin, worker, department);
  await draftShift(admin, department, 10);

  const limitWeeklyHours = async (hours: string) => {
    await admin.goto('/employees');
    await admin.getByLabel('Search employees').fill(worker);
    await admin.getByRole('button', { name: `Limits of E2E ${worker}` }).click();
    const dialog = admin.getByRole('dialog', { name: `Limits: E2E ${worker}` });
    await dialog.getByLabel('Hours per week, at most').fill(hours);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    await expect(dialog.getByRole('row', { name: `Hours per week, at most ${hours} Values of this person` })).toBeVisible();
  };

  await limitWeeklyHours('4');
  const panel = await openShift(admin, department, 'Staff');
  await panel.getByRole('button', { name: 'Assign someone' }).click();
  const person = panel.getByRole('listitem').filter({ hasText: worker });
  await expect(person).toContainText('exceeding the maximum of 4h');
  await expect(person.getByRole('button', { name: 'Assign', exact: true })).toBeDisabled();

  await limitWeeklyHours('20');
  await assign(await openShift(admin, department, 'Staff'), worker);
  await admin.context().close();
});
