/**
 * A person's own password (#1211): they change it in Settings and the old one
 * stops working; once it is forgotten, an administrator hands over a link to
 * choose another.
 *
 * The e2e backend sends no email, so the administrator is shown the link.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { adminPage, login, loginFromOwnAddress } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

/** The sign-in form refuses the password. */
async function expectRefused(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await loginFromOwnAddress(page);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByText('Invalid email or password')).toBeVisible();
}

test('a changed password replaces the old one, and a link replaces a forgotten one', async ({ browser, page }) => {
  const email = `password-${Date.now()}@example.invalid`;
  const [initial, changed, chosen] = ['set-for-them-1', 'changed-by-me-1', 'chosen-by-link-1'];

  const admin = await adminPage(browser);
  await admin.goto('/admin/users');
  await admin.locator('#account-email').fill(email);
  await admin.getByLabel('First name').fill('New');
  await admin.getByLabel('Last name').fill('Employee');
  await admin.getByLabel('Role', { exact: true }).selectOption('Employee');
  await admin.getByLabel('Org unit').selectOption('Surgery');
  await admin.getByLabel('Set an initial password').check();
  await admin.getByLabel('Initial password', { exact: true }).fill(initial);
  await admin.getByRole('button', { name: 'Create account' }).click();
  await admin.locator('#account-search').fill(email);
  const row = admin.getByRole('row').filter({ hasText: email });
  await expect(row).toBeVisible();

  await login(page, email, initial);
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Security' }).click();
  await page.getByLabel('Current password').fill(initial);
  await page.getByLabel('New password').fill(changed);
  await page.getByLabel('Repeat the password').fill(changed);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('Your password is changed.')).toBeVisible();
  // The device it was changed on stays signed in.
  await page.reload();
  await expect(page).toHaveURL(/\/settings$/);

  const other = await (await browser.newContext()).newPage();
  await expectRefused(other, email, initial);
  await login(other, email, changed);

  await admin.reload();
  await admin.locator('#account-search').fill(email);
  await row.getByRole('button', { name: 'Password link' }).click();
  const link = new URL(await admin.getByLabel(`Give ${email} this one-time link`).inputValue());
  await admin.context().close();

  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(link.pathname + link.hash);
  await visitor.getByLabel('New password').fill(chosen);
  await visitor.getByLabel('Repeat the password').fill(chosen);
  await visitor.getByRole('button', { name: 'Set password' }).click();
  await expect(visitor.getByText('Your password is set.')).toBeVisible();
  await expectRefused(visitor, email, changed);
  await login(visitor, email, chosen);

  for (const signedIn of [other, visitor]) await signedIn.context().close();
});
