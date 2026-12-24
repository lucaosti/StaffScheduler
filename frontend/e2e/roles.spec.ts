/**
 * A role made by the administrator decides what the person who gets it can
 * open, until it is taken back (#1213).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { addEmployee, adminPage, login } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a new role opens the reports to its holder until it is revoked', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const role = `E2E reports ${id}`;

  const admin = await adminPage(browser);
  const account = await addEmployee(admin, `Role-${id}`, 'Surgery');
  await login(page, account.email, account.password);
  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(menu.getByRole('link', { name: 'My shifts' })).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Reports' })).toHaveCount(0);

  await admin.goto('/admin/rbac');
  await admin.getByRole('button', { name: 'New Role' }).click();
  const dialog = admin.getByRole('dialog');
  await dialog.getByLabel('Name *').fill(role);
  await dialog.getByLabel('report.read', { exact: true }).check();
  await dialog.getByRole('button', { name: 'Create Role' }).click();
  await expect(admin.getByRole('row').filter({ hasText: role })).toContainText('report.read');

  await admin.getByRole('button', { name: 'User Role Grants' }).click();
  await admin.getByLabel('Search by name or email').fill(account.email);
  await admin.getByRole('option').filter({ hasText: account.email }).click();
  await admin.getByLabel('Role *').selectOption(role);
  await admin.getByRole('button', { name: 'Grant Role' }).click();
  await expect(admin.getByRole('row').filter({ hasText: role })).toContainText('Global');

  await page.reload();
  await menu.getByRole('link', { name: 'Reports' }).click();
  await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Roles' })).toHaveCount(0);

  await admin.getByRole('button', { name: `Revoke role ${role}` }).click();
  await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(admin.getByRole('row').filter({ hasText: role })).toHaveCount(0);
  await page.goto('/reports');
  await expect(page.getByText('You do not have permission to view that page.')).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Reports' })).toHaveCount(0);
  await admin.context().close();
});
