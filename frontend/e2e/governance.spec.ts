/**
 * A responsibility rule from its form to the matrix and away (#1198), chosen
 * and shown by name all the way.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

test('an administrator adds a responsibility rule, finds it in the matrix and deletes it', async ({ page }) => {
  // The browser projects share a database: the description tells this rule apart.
  const description = `E2E rule ${Date.now().toString(36)}`;

  await page.goto('/governance');
  await page.getByRole('button', { name: 'Add Rule' }).click();
  await page.getByLabel('Subject Type').selectOption('Department');
  await page.getByLabel('Subject', { exact: true }).selectOption('Surgery');
  await page.getByLabel('Permission', { exact: true }).selectOption('policy.read');
  await page.getByLabel('Responsible Org Unit').selectOption('Nursing');
  await page.getByPlaceholder('Optional').fill(description);
  await page.getByRole('button', { name: 'Save Rule' }).click();

  const rule = page.getByRole('row').filter({ hasText: description });
  for (const [column, text] of ['Department', 'Surgery', 'policy.read', 'Nursing'].entries()) {
    await expect(rule.getByRole('cell').nth(column)).toHaveText(text);
  }

  await page.goto('/governance/raci-matrix');
  await page.getByLabel('Filter matrix').fill('Surgery');
  await expect(page.getByRole('columnheader', { name: 'Surgery' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'policy.read' }).getByTitle(description)).toHaveText('Nursing');

  await page.goto('/governance');
  page.once('dialog', (dialog) => dialog.accept());
  await rule.getByRole('button', { name: 'Delete' }).click();
  await expect(rule).toHaveCount(0);
});
