/**
 * What an administrator does is in the audit log, with its author and what
 * was written, and in the file exported from it (#1331).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });
test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a new employee is found in the audit log and in its export', async ({ page }) => {
  const lastName = `Audit-${Date.now().toString(36)}`;
  const { email } = await addEmployee(page, lastName, 'Surgery');

  await page.goto('/admin/audit-logs');
  await page.getByLabel('Entity Type').fill('user');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  const entry = page.getByRole('row').filter({ hasText: email }).filter({ has: page.getByRole('button') }).first();
  await entry.getByRole('button', { name: 'Expand entry' }).click();
  await expect(page.locator('pre').filter({ hasText: `"lastName": "${lastName}"` })).toBeVisible();

  const link = await page.getByRole('link', { name: 'Export CSV' }).getAttribute('href');
  expect(await (await page.request.get(link!)).text()).toContain(email);

  await page.getByLabel('Entity Type').fill('no-such-entity');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByText('No audit entries match the current filters.')).toBeVisible();
});
