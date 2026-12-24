/**
 * A rule about the employee record, set in Settings, decides what the employee
 * form accepts.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

test('a phone number required in settings is required in the employee form', async ({ page }) => {
  const lastName = `Phone ${Date.now()}`;
  const message = 'Give a phone number for emergencies';
  const { email } = await addEmployee(page, lastName, 'Surgery');
  page.on('dialog', (dialog) => dialog.accept());

  const openRules = async () => {
    await page.goto('/settings');
    await page.getByRole('button', { name: 'Employee Fields' }).click();
  };
  const phoneRule = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'phone', exact: true }) });
  const editPerson = async (phone: string) => {
    await page.goto('/employees');
    await page.getByPlaceholder('Search employees').fill(email);
    await page.getByRole('row', { name: email }).getByRole('button', { name: 'Edit employee' }).click();
    await page.getByLabel('Phone', { exact: true }).fill(phone);
    await page.getByRole('button', { name: 'Update Employee' }).click();
  };
  const refusal = page.getByRole('alert').filter({ hasText: message });

  await openRules();
  await phoneRule.getByRole('button', { name: 'Add rule' }).click();
  await page.getByLabel('Required', { exact: true }).check();
  await page.getByLabel('Message shown when the rule refuses a value').fill(message);
  await page.getByRole('button', { name: 'Save rule' }).click();
  await expect(phoneRule).toContainText(message);

  try {
    await editPerson('');
    await expect(refusal).toBeVisible();
    await page.getByLabel('Phone', { exact: true }).fill('+39 02 555 0100');
    await page.getByRole('button', { name: 'Update Employee' }).click();
    await expect(page.getByLabel('Phone', { exact: true })).toHaveCount(0);
  } finally {
    await openRules();
    await phoneRule.getByRole('button', { name: 'Remove' }).click();
    await expect(phoneRule.getByRole('button', { name: 'Add rule' })).toBeVisible();
  }

  await editPerson('');
  await expect(page.getByLabel('Phone', { exact: true })).toHaveCount(0);
});
