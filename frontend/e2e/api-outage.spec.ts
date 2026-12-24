/**
 * The API stops answering while someone works, and comes back: every page says
 * so, keeps its place and what was typed, and goes on.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

const API = '**/api/v1/**';

test('a page, a reload and a save say that the server is away, and go on when it is back', async ({ page }) => {
  const unreachable = page.getByRole('alert').filter({ hasText: 'The server cannot be reached.' });
  const tryAgain = unreachable.getByRole('button', { name: 'Try Again' });
  const stop = () => page.route(API, (route) => route.abort());
  const start = () => page.unroute(API);

  await page.goto('/dashboard');
  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(menu.getByRole('link', { name: 'Shifts', exact: true })).toBeVisible();

  await stop();
  await menu.getByRole('link', { name: 'Shifts', exact: true }).click();
  await expect(tryAgain).toBeVisible();
  await start();
  await tryAgain.click();
  await expect(unreachable).toHaveCount(0);

  await stop();
  await page.reload();
  await expect(tryAgain).toBeVisible();
  await expect(page).toHaveURL(/\/shifts$/);
  await start();
  await tryAgain.click();
  await expect(page.getByRole('heading', { name: 'Shift Management' })).toBeVisible();
  await expect(page).toHaveURL(/\/shifts$/);

  await page.goto('/admin/skills');
  const skill = `E2E outage ${Date.now()}`;
  const name = page.getByLabel('Name', { exact: true });
  await name.fill(skill);
  await stop();
  await page.getByRole('button', { name: 'Add skill' }).click();
  await expect(unreachable).toBeVisible();
  await expect(name).toHaveValue(skill);
  await start();
  await page.getByRole('button', { name: 'Add skill' }).click();
  await expect(page.getByRole('cell', { name: skill })).toBeVisible();
  await expect(unreachable).toHaveCount(0);
});
