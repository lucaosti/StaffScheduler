/**
 * Smoke: the login form, for a valid and an invalid account. The other specs
 * use the sessions `global-setup.ts` saves.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN, login, loginFromOwnAddress } from './helpers';

test.describe('authentication', () => {
  test('admin can sign in', async ({ page }) => {
    await login(page, ADMIN.email, ADMIN.password);
    await expect(page.getByRole('heading', { level: 5, name: /staff scheduler/i })).toBeVisible();
  });

  test('invalid credentials surface an error message', async ({ page }) => {
    await loginFromOwnAddress(page);
    await page.goto('/login');
    await page.getByLabel('Email').fill('nobody@example.invalid');
    await page.getByLabel('Password').fill('wrong-password');
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page.locator('[role="alert"].alert-danger')).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
  });
});
