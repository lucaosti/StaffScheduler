/**
 * The currency chosen in Settings is the one amounts are shown in.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

test('a new currency reaches the employee list', async ({ page }) => {
  const { email } = await addEmployee(page, `Currency ${Date.now()}`, 'Surgery');
  const person = page.getByRole('row', { name: email });
  await person.getByRole('button', { name: 'Edit employee' }).click();
  await page.getByLabel('Hourly Rate', { exact: true }).fill('20');
  await page.getByRole('button', { name: 'Update Employee' }).click();
  await expect(person).toContainText('€20.00');

  const chooseCurrency = async (code: string) => {
    await page.goto('/settings');
    await page.getByRole('button', { name: 'System', exact: true }).click();
    await page.getByLabel('Currency', { exact: true }).selectOption(code);
    await page.getByRole('button', { name: 'Save System Settings' }).click();
    await expect(page.getByText('System settings saved successfully.')).toBeVisible();
  };

  try {
    await chooseCurrency('USD');
    await page.goto('/employees');
    await page.getByPlaceholder('Search employees').fill(email);
    await expect(person).toContainText('$20.00');
  } finally {
    await chooseCurrency('EUR');
  }
});
