/**
 * The directory: the additional fields of a person, their vCard, and the
 * accounts made from a vCard file (#1331).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage, apiLogin } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a person sees their additional fields, and the vCard holds those meant for it', async ({ browser, page }) => {
  const lastName = `Card-${Date.now().toString(36)}`;
  const admin = await adminPage(browser);
  const account = await addEmployee(admin, lastName, 'Surgery');

  await admin.goto('/directory');
  await admin.getByLabel('Person', { exact: true }).selectOption({ label: `E2E ${lastName}` });
  for (const [field, value, inCard] of [['Badge', 'B-17', true], ['Locker', 'L-42', false]] as const) {
    await admin.getByLabel('Field', { exact: true }).fill(field);
    await admin.getByLabel('Value', { exact: true }).fill(value);
    await admin.getByLabel('In the vCard').setChecked(inCard);
    await admin.getByRole('button', { name: 'Save field' }).click();
    await expect(admin.getByRole('row').filter({ hasText: field })).toContainText(value);
  }

  expect((await apiLogin(page.request, account)).status()).toBe(200);
  await page.goto('/directory');
  await expect(page.getByRole('row').filter({ hasText: 'B-17' })).toContainText('In the vCard');
  await expect(page.getByRole('row').filter({ hasText: 'L-42' })).toContainText('Not in the vCard');
  const link = await page.getByRole('link', { name: 'Download vCard' }).getAttribute('href');
  const card = await (await page.request.get(link!)).text();
  expect(card).toContain(`EMAIL:${account.email}`);
  expect(card).toContain('B-17');
  expect(card).not.toContain('L-42');
  await admin.context().close();
});

test('a vCard file makes an account for each new address, and leaves the others alone', async ({ browser, page }) => {
  const id = Date.now().toString(36);
  const email = `vcard-${id}@example.invalid`;
  const password = 'e2e-password-1';
  const card = (name: string, address: string) =>
    ['BEGIN:VCARD', 'VERSION:4.0', `FN:Vera ${name}`, `N:${name};Vera;;;`, `EMAIL:${address}`, 'X-ROLE:Employee', 'END:VCARD'].join('\r\n');

  const admin = await adminPage(browser);
  await admin.goto('/directory');
  await admin.getByLabel('.vcf file').setInputFiles({
    name: 'people.vcf',
    mimeType: 'text/vcard',
    buffer: Buffer.from([card(id, email), card('Known', 'emp01@demo.staffscheduler.local')].join('\r\n')),
  });
  await admin.getByRole('button', { name: 'Preview people.vcf' }).click();
  await expect(admin.getByRole('row').filter({ hasText: email })).toContainText('Will create an account');
  await expect(admin.getByRole('row').filter({ hasText: 'Vera Known' })).toContainText('Will skip');

  await admin.getByLabel('Org unit').selectOption({ label: 'Surgery' });
  await admin.getByLabel('Set an initial password').check();
  await admin.getByLabel('Initial password', { exact: true }).fill(password);
  await admin.getByRole('button', { name: 'Confirm import (1 account)' }).click();
  await expect(admin.getByText('Created 1 account.')).toBeVisible();

  expect((await apiLogin(page.request, { email, password })).status()).toBe(200);
  await page.goto('/directory');
  await expect(page.getByText(`Vera ${id}`, { exact: true })).toBeVisible();
  await admin.context().close();
});
