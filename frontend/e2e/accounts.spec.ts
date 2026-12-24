/**
 * Smoke: an account from its creation to its first sign-in, and to the end of
 * its access. One account gets a role and a password from the administrator;
 * the other belongs to a new employee, who is invited to choose their own.
 *
 * The e2e backend sends no email, so the administrator is shown the link.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { adminPage, apiLogin, login } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('an account works with its role until it is deactivated', async ({ browser, page }) => {
  const account = { email: `account-${Date.now()}@example.invalid`, password: 'set-for-them-1' };

  const admin = await adminPage(browser);
  await admin.goto('/admin/users');
  await admin.locator('#account-email').fill(account.email);
  await admin.getByLabel('First name').fill('New');
  await admin.getByLabel('Last name').fill('Manager');
  await admin.getByLabel('Role', { exact: true }).selectOption('Manager');
  await admin.getByLabel('Org unit').selectOption('Surgery');
  await admin.getByLabel('Set an initial password').check();
  await admin.getByLabel('Initial password', { exact: true }).fill(account.password);
  await admin.getByRole('button', { name: 'Create account' }).click();
  await admin.locator('#account-search').fill(account.email);
  const row = admin.getByRole('row').filter({ hasText: account.email });
  await expect(row).toContainText('Manager');

  await login(page, account.email, account.password);
  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(menu.getByRole('link', { name: 'Roles' })).toHaveCount(0);
  await menu.getByRole('link', { name: 'Reports' }).click();
  await expect(page).toHaveURL(/\/reports$/);
  await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();

  await row.getByRole('button', { name: 'Deactivate' }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Deactivate' }).click();
  await expect(row).toContainText('Deactivated');
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  expect((await apiLogin(page.request, account)).status()).toBe(401);
  await admin.context().close();
});

test('an employee added by the administrator chooses a password and signs in', async ({ browser, page }) => {
  const id = Date.now();
  const email = `invited-${id}@example.invalid`;

  const admin = await adminPage(browser);
  await admin.goto('/employees');
  await admin.getByRole('button', { name: 'Add Employee' }).click();
  await admin.getByLabel('Employee ID *', { exact: true }).fill(`E2E-${id}`);
  await admin.getByLabel('Email *', { exact: true }).fill(email);
  await admin.getByLabel('First Name *', { exact: true }).fill('Invited');
  await admin.getByLabel('Last Name *', { exact: true }).fill('Person');
  await admin.getByLabel('Department', { exact: true }).selectOption('Surgery');
  await admin.getByRole('button', { name: 'Create Employee' }).click();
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
