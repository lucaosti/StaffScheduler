/**
 * The vacation days an administrator gives to a person, and what is left of
 * them after an approved request (#1331).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { PEDIATRICS, addEmployee, adminPage, apiLogin, sessionPage } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('the balance of a request counts the vacation already approved', async ({ browser, page }) => {
  const lastName = `Leave-${Date.now().toString(36)}`;
  const admin = await adminPage(browser);
  const account = await addEmployee(admin, lastName, 'Pediatrics');
  // Next year, whatever the date of the run: no holiday, and both days in one year.
  const year = String(Number(todayIso().slice(0, 4)) + 1);
  const [first, second] = [`${year}-02-10`, `${year}-02-11`];

  await admin.goto('/admin/employment-contracts');
  await admin.getByLabel('Person', { exact: true }).selectOption({ label: `E2E ${lastName}` });
  await admin.getByLabel('From year').fill(year);
  await admin.getByLabel('Days a year').fill('20');
  await admin.getByRole('button', { name: 'Save vacation days' }).click();
  await expect(admin.getByText(`From ${year}: 20 days a year`)).toBeVisible();

  expect((await apiLogin(page.request, account)).status()).toBe(200);
  await page.goto('/time-off');
  const form = page.getByRole('form', { name: 'Request' });
  const choose = async (day: string) => {
    await form.getByLabel('From', { exact: true }).fill(day);
    await form.getByLabel('To', { exact: true }).fill(day);
  };
  await choose(first);
  await expect(page.getByText(`${year}: days used 1, left 19 of 20`)).toBeVisible();
  await page.getByRole('button', { name: 'Request', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: first })).toContainText('pending');

  const manager = await sessionPage(browser, PEDIATRICS.manager.stateFile);
  await manager.goto('/time-off');
  await manager.getByRole('button', { name: `Approve — E2E ${lastName}, ${first}` }).click();
  await manager.getByRole('dialog').getByRole('button', { name: 'Confirm approve' }).click();
  await expect(manager.getByRole('status').filter({ hasText: first })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: first })).toContainText('approved');
  await choose(second);
  await expect(page.getByText(`${year}: days used 1, left 18 of 20`)).toBeVisible();
  await manager.context().close();
  await admin.context().close();
});
