/**
 * An administrator downloads what is held about a person, then erases it: the
 * records stay, the name goes, and the shift ahead is free again (#1036).
 *
 * @author Luca Ostinelli
 */

import { readFile } from 'fs/promises';
import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, apiLogin, login } from './helpers';
import { addDepartment, assign, draftShift, openShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('the data of a person is downloaded, then erased', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E privacy ${id}`;
  const lastName = `Private-${id}`;
  const daysAhead = 10;

  const admin = await adminPage(browser);
  await addDepartment(admin, department);
  const account = await addEmployee(admin, lastName, department);
  await draftShift(admin, department, daysAhead);
  await assign(await openShift(admin, department, 'Staff'), lastName);
  await login(page, account.email, account.password);

  await admin.goto('/admin/users');
  await admin.locator('#account-search').fill(account.email);
  const row = admin.getByRole('row').filter({ hasText: account.email });
  const downloading = admin.waitForEvent('download');
  await row.getByRole('link', { name: 'Export data' }).click();
  const download = await downloading;
  const personId = /^person-(\d+)\.json$/.exec(download.suggestedFilename())![1];
  const { data } = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(data.account).toMatchObject({ email: account.email, firstName: 'E2E', lastName });
  expect(data.departments).toEqual([{ name: department }]);
  expect(data.assignments).toEqual([
    expect.objectContaining({ date: todayIso(daysAhead), startTime: '08:30:00', department, status: 'pending' }),
  ]);

  await row.getByRole('button', { name: 'Erase data' }).click();
  const dialog = admin.getByRole('dialog', { name: `Erase the data of E2E ${lastName}` });
  await expect(dialog).toContainText('Left without this person: future shifts 1, on-call periods 0.');
  const name = dialog.getByLabel(`Type E2E ${lastName} to confirm`);
  await name.fill(lastName);
  await dialog.getByRole('button', { name: 'Erase data' }).click();
  await expect(dialog.getByText('The name does not match.')).toBeVisible();
  await name.fill(`E2E ${lastName}`);
  await dialog.getByRole('button', { name: 'Erase data' }).click();
  await expect(dialog).toBeHidden();
  await expect(admin.getByText('No accounts match.')).toBeVisible();

  const erased = `Erased person ${personId}`;
  await admin.locator('#account-search').fill(`erased-${personId}@erased.invalid`);
  const erasedRow = admin.getByRole('row').filter({ hasText: erased });
  await expect(erasedRow).toBeVisible();
  await expect(erasedRow.locator('a, button')).toHaveCount(0);

  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  expect((await apiLogin(page.request, account)).status()).toBe(401);

  const panel = await openShift(admin, department, 'Staff');
  await expect(panel.getByRole('listitem').filter({ hasText: erased })).toContainText('cancelled');
  await expect(panel.getByText(lastName)).toHaveCount(0);
  await admin.context().close();
});
