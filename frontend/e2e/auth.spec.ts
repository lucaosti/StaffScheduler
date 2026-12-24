/**
 * Smoke: a refused login. `global-setup.ts` signs every demo account in through
 * the same form, so the successful login is proven before any spec runs.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';

test.describe('authentication', () => {
  test('invalid credentials surface an error message', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel('Email').fill('nobody@example.invalid');
    await page.getByLabel('Password').fill('wrong-password');
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page.locator('[role="alert"].alert-danger')).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
  });
});
