/**
 * Smoke: one person's session, from an expired access token to signing out and
 * signing in again with a second factor. It uses a new account, because the
 * seeded ones must stay as they are.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { totp } from '../../backend/src/utils/totp';
import { apiLogin, loginFromOwnAddress, newAccountPage } from './helpers';

test('a session refreshes, ends on logout and starts again with a second factor', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'Nothing here depends on the engine');
  const { page, account } = await newAccountPage(browser, 'Employee');
  const context = page.context();
  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  let secret = '';
  let recoveryCode = '';

  await test.step('an expired access token is renewed without signing in again', async () => {
    // The cookie lives exactly as long as the token, so its loss is the expiry.
    await context.clearCookies({ name: 'token' });
    const refreshed = page.waitForResponse((res) => res.url().endsWith('/auth/refresh') && res.ok());
    await menu.getByRole('link', { name: 'Time off' }).click();
    await refreshed;
    await expect(page).toHaveURL(/\/time-off$/);
    await expect(page.getByRole('heading', { name: 'Time off', exact: true })).toBeVisible();
  });

  await test.step('an employee turns on two-factor sign-in in Settings', async () => {
    await menu.getByRole('link', { name: 'Settings' }).click();
    const tabs = page.locator('.nav-tabs');
    await tabs.getByRole('button', { name: 'Security' }).click();
    await expect(tabs.getByRole('button', { name: 'System' })).toBeHidden();
    await page.getByRole('button', { name: 'Set up' }).first().click();
    secret = (await page.getByText('Secret: ').innerText()).replace('Secret: ', '');
    await page.getByLabel('Code from your app').fill(totp(secret));
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    recoveryCode = await page.locator('.alert-info li').first().innerText();
    await page.getByRole('button', { name: 'I have saved them' }).click();
    await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
  });

  await test.step('logout ends the session for the browser and for its old cookies', async () => {
    const storageState = await context.storageState();
    const revoked = page.waitForResponse((res) => res.url().endsWith('/auth/refresh/logout'));
    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await revoked;

    await page.goBack();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/time-off');
    await expect(page).toHaveURL(/\/login$/);

    const stolen = await browser.newContext({ storageState });
    expect((await stolen.request.get('/api/v1/auth/verify')).status()).toBe(401);
    expect((await stolen.request.post('/api/v1/auth/refresh', { data: {} })).status()).toBe(401);
    await stolen.close();
  });

  await test.step('signing in asks for the code, and returns to the page that asked for a session', async () => {
    await loginFromOwnAddress(page);
    await page.getByLabel('Email').fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await page.getByLabel('Two-factor code').fill(totp(secret));
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/\/time-off$/);
  });

  await test.step('a recovery code signs in once', async () => {
    const signIn = () => apiLogin(context.request, { ...account, code: recoveryCode });
    expect((await signIn()).status()).toBe(200);
    const again = await signIn();
    expect(again.status()).toBe(401);
    expect((await again.json()).error.code).toBe('TWO_FACTOR_INVALID');
  });
});
