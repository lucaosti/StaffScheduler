/**
 * The administrator enters a public holiday once, on a unit; planners find it
 * there, on the units below it (#1055) and where they plan (#1244), and cannot
 * change it.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { adminPage, managerPage } from './helpers';
import { chooseDepartment } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a public holiday added by the administrator is seen by planners', async ({ browser }) => {
  const id = Date.now().toString(36);
  const [unit, unitBelow, department, holiday] = [
    `E2E holidays ${id}`,
    `E2E holidays below ${id}`,
    `E2E holidays department ${id}`,
    `Patron saint ${id}`,
  ];
  const date = todayIso();
  const openHolidays = async (page: Page, unitName: string) => {
    await page.goto('/org');
    await page.getByRole('button', { name: 'Public holidays' }).click();
    await page.getByLabel('Org unit').selectOption(unitName);
  };

  const admin = await adminPage(browser);
  await admin.goto('/org');
  for (const [name, parent] of [[unit, 'Hospital'], [unitBelow, unit]]) {
    await admin.getByRole('button', { name: 'New unit' }).click();
    const dialog = admin.getByRole('dialog');
    await dialog.getByLabel('Unit name').fill(name);
    await dialog.getByLabel('Parent unit').selectOption(parent);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
  }
  await admin.getByRole('button', { name: 'Departments', exact: true }).click();
  await admin.getByRole('button', { name: 'New department' }).click();
  const newDepartment = admin.getByRole('dialog');
  await newDepartment.getByLabel('Name', { exact: true }).fill(department);
  await newDepartment.getByLabel('Org unit').selectOption(unitBelow);
  // The person `managerPage` signs in: a manager plans the departments they head.
  await newDepartment.getByLabel('Manager').selectOption({ label: 'Mara Demo' });
  await newDepartment.getByRole('button', { name: 'Save' }).click();
  await expect(newDepartment).toBeHidden();

  await openHolidays(admin, unit);
  await admin.getByLabel('Date', { exact: true }).fill(date);
  await admin.getByLabel('Name', { exact: true }).fill(holiday);
  await admin.getByRole('button', { name: 'Add holiday' }).click();
  await expect(admin.getByRole('row').filter({ hasText: holiday })).toContainText(date);

  const planner = await managerPage(browser);
  const seen = planner.getByRole('row').filter({ hasText: holiday });
  for (const name of [unit, unitBelow]) {
    await openHolidays(planner, name);
    await expect(seen).toContainText(date);
    await expect(seen).toContainText(unit);
  }
  await expect(seen.getByRole('button')).toHaveCount(0);
  await expect(planner.getByRole('button', { name: 'Add holiday' })).toHaveCount(0);

  await planner.goto('/schedule');
  await chooseDepartment(planner, department);
  await expect(planner.getByRole('columnheader').filter({ hasText: holiday })).toBeVisible();
  await planner.getByRole('button', { name: /month/i }).click();
  await expect(planner.getByRole('cell').filter({ hasText: holiday })).toBeVisible();

  await admin.getByRole('button', { name: `Delete ${holiday}, ${date}` }).click();
  await expect(admin.getByRole('row').filter({ hasText: holiday })).toHaveCount(0);

  for (const page of [admin, planner]) await page.context().close();
});
