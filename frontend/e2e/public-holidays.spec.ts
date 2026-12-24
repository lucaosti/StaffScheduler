/**
 * The administrator enters a public holiday once, on a unit; planners find it
 * there and on the units below it, and cannot change it (#1055).
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { adminPage, managerPage } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a public holiday added by the administrator is seen by planners', async ({ browser }) => {
  const id = Date.now().toString(36);
  const [unit, unitBelow, holiday] = [`E2E holidays ${id}`, `E2E holidays below ${id}`, `Patron saint ${id}`];
  const date = todayIso(40);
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

  await admin.getByRole('button', { name: `Delete ${holiday}, ${date}` }).click();
  await expect(admin.getByRole('row').filter({ hasText: holiday })).toHaveCount(0);

  for (const page of [admin, planner]) await page.context().close();
});
