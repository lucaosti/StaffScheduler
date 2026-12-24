/**
 * Smoke: the personal settings of a user without administrative permissions.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { totp } from '../../backend/src/utils/totp';
import { newEmployeePage } from './helpers';

test('an employee turns on two-factor sign-in', async ({ browser, browserName }) => {
  // One run is enough, and it leaves room in the login limit of ten per address.
  test.skip(browserName !== 'chromium');
  const page = await newEmployeePage(browser);

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Settings' }).click();
  const tabs = page.locator('.nav-tabs');
  await tabs.getByRole('button', { name: 'Security' }).click();
  await expect(tabs.getByRole('button', { name: 'System' })).toBeHidden();
  await page.getByRole('button', { name: 'Set up' }).first().click();
  const secret = (await page.getByText('Secret: ').innerText()).replace('Secret: ', '');
  await page.getByLabel('Code from your app').fill(totp(secret));
  await page.getByRole('button', { name: 'Enable', exact: true }).click();
  await page.getByRole('button', { name: 'I have saved them' }).click();
  await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
});
