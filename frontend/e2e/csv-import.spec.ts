/**
 * Employees imported from a CSV file, from a refused row to a first sign-in.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { adminPage, apiLogin } from './helpers';

test('a file with a wrong row is corrected, and an imported person signs in', async ({ browser, browserName, page }) => {
  test.skip(browserName !== 'chromium', 'Nothing here depends on the engine');
  const stamp = Date.now();
  const imported = { email: `imported-${stamp}@example.invalid`, password: 'given-by-admin' };
  const file = (rate: string) => ({
    name: 'employees.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      // As Excel saves it in Italian; without a role, both get the default one.
      'email;firstName;lastName;role;hourlyRate\r\n' +
        `${imported.email};Ines;Imported;;21,50\r\n` +
        `imported-too-${stamp}@example.invalid;Ivo;Imported;;${rate}\r\n`
    ),
  });

  const admin = await adminPage(browser);
  await admin.goto('/employees');
  await admin.getByRole('button', { name: 'Import CSV' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Import employees' });
  await dialog.getByLabel('Org unit').selectOption({ index: 1 });
  await dialog.getByLabel('Set an initial password').check();
  await dialog.getByLabel('Initial password', { exact: true }).fill(imported.password);
  await dialog.getByLabel('CSV file').setInputFiles(file('100000000'));
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog.getByRole('listitem')).toHaveText(/^Row 3: hourlyRate: /);

  await dialog.getByLabel('CSV file').setInputFiles(file('22'));
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(admin.getByText('Rows imported: 2')).toBeVisible();
  await expect(dialog).toBeHidden();
  await admin.getByLabel('Search employees').fill(imported.email);
  await expect(admin.getByRole('table').getByText('Ines Imported')).toBeVisible();
  await admin.context().close();

  expect((await apiLogin(page.request, imported)).status()).toBe(200);
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('link', { name: 'My shifts' })).toBeVisible();
});
