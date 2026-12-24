/**
 * Smoke: an invited account, from its creation to its first sign-in.
 *
 * The e2e backend sends no email, so the administrator is shown the link.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { adminPage, login } from './helpers';

test('an invited person chooses a password and signs in', async ({ browser, browserName, page }) => {
  // One run is enough, and it leaves room in the login limit of ten per address.
  test.skip(browserName !== 'chromium');
  const email = `invited-${Date.now()}@example.invalid`;

  const admin = await adminPage(browser);
  await admin.goto('/admin/users');
  await admin.locator('#account-email').fill(email);
  await admin.getByLabel('First name').fill('Invited');
  await admin.getByLabel('Last name').fill('Person');
  await admin.getByLabel('Org unit').selectOption({ index: 1 });
  await admin.getByRole('button', { name: 'Create account' }).click();
  const link = new URL(await admin.getByLabel(`Give ${email} this one-time link`).inputValue());
  await admin.context().close();

  await page.goto(link.pathname + link.hash);
  await expect(page).toHaveURL(/\/set-password$/);
  await page.getByLabel('New password').fill('chosen-by-me');
  await page.getByLabel('Repeat the password').fill('chosen-by-me');
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(page.getByText('Your password is set.')).toBeVisible();

  await login(page, email, 'chosen-by-me');
});
