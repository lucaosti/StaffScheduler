/**
 * An administrator builds a unit and its department, adds people to them and
 * changes what they set, all from the pages (#1213).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });
test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('an administrator adds a unit, a department and people, and edits them', async ({ page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E department ${id}`;
  const [oldUnit, unit] = [`E2E unit ${id}`, `E2E renamed unit ${id}`];
  const [manager, person] = [`Manager-${id}`, `Person-${id}`];

  const row = (text: string) => page.getByRole('row').filter({ hasText: text });
  const dialog = page.getByRole('dialog');
  const save = async () => {
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
  };
  const openDepartments = () => page.getByRole('button', { name: 'Departments', exact: true }).click();

  await page.goto('/org');
  await page.getByRole('button', { name: 'New unit' }).click();
  await dialog.getByLabel('Unit name').fill(oldUnit);
  await dialog.getByLabel('Parent unit').selectOption('Hospital');
  await save();
  await expect(row(oldUnit)).toBeVisible();

  await openDepartments();
  await page.getByRole('button', { name: 'New department' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill(department);
  await dialog.getByLabel('Org unit').selectOption(oldUnit);
  await save();
  await expect(row(department)).toContainText(oldUnit);

  await addEmployee(page, manager, department);
  await addEmployee(page, person, department);
  await row(person).getByRole('button', { name: 'Edit employee' }).click();
  await page.getByLabel('Position').fill('Technician');
  await page.getByLabel('Hourly Rate (€)').fill('21.5');
  await page.getByRole('button', { name: 'Update Employee' }).click();
  await expect(row(person)).toContainText('Technician');
  await expect(row(person)).toContainText('€21.50');

  await page.goto('/org');
  await row(oldUnit).getByRole('button', { name: 'Edit' }).click();
  await dialog.getByLabel('Unit name').fill(unit);
  await dialog.getByLabel('Manager').selectOption(`E2E ${manager}`);
  await save();
  await openDepartments();
  await row(department).getByRole('button', { name: 'Edit' }).click();
  await dialog.getByLabel('Description').fill('Opened for the journey');
  await dialog.getByLabel('Manager').selectOption(`E2E ${manager}`);
  await save();

  await page.reload();
  await expect(row(unit)).toContainText(`E2E ${manager}`);
  await openDepartments();
  for (const text of ['Opened for the journey', `E2E ${manager}`, unit]) {
    await expect(row(department)).toContainText(text);
  }

  await page.getByRole('button', { name: 'Tree', exact: true }).click();
  await row(unit).getByRole('button', { name: 'Members' }).click();
  for (const lastName of [manager, person]) await expect(row(`E2E ${lastName}`)).toContainText('primary');
});
