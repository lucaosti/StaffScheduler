/**
 * A responsibility rule from its form to the matrix, off and on again, and away
 * (#1198), chosen and shown by name all the way. The menu moves between the two
 * pages, so what one page changes must reach the data the other already read.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

// The form offers the codes of the approval steps that go by a rule. The seed has none, so one
// workflow gets such a step after its own for the length of the test.
const WORKFLOWS = '/api/v1/approval-workflows';
let workflow: { id: number; steps: object[] };

test.beforeEach(async ({ page }) => {
  // A page renews a session that has expired; a bare request does not.
  await page.goto('/governance');
  await expect(page.getByRole('button', { name: 'Add Rule' })).toBeVisible();
  workflow = (await (await page.request.get(`${WORKFLOWS}/Policy.Exception`)).json()).data;
  const byRule = { stepOrder: workflow.steps.length + 1, approverScope: 'responsibility_rule', approverPermissionCode: 'policy.read' };
  const changed = await page.request.put(`${WORKFLOWS}/${workflow.id}`, { data: { steps: [...workflow.steps, byRule] } });
  expect(changed.ok()).toBe(true);
});

test.afterEach(async ({ page }) => {
  const restored = await page.request.put(`${WORKFLOWS}/${workflow.id}`, { data: { steps: workflow.steps } });
  expect(restored.ok()).toBe(true);
});

test('an administrator adds a responsibility rule, finds it in the matrix, turns it off and on and deletes it', async ({ page }) => {
  // The browser projects share a database: the description tells this rule apart.
  const description = `E2E rule ${Date.now().toString(36)}`;
  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  const openMatrix = async () => {
    await menu.getByRole('link', { name: 'RACI Matrix' }).click();
    await expect(page.getByRole('heading', { name: 'Responsibility Matrix' })).toBeVisible();
  };
  const openRules = () => menu.getByRole('link', { name: 'Governance', exact: true }).click();
  const inMatrix = page.getByTitle(description);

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

  await openMatrix();
  await page.getByLabel('Filter matrix').fill('Surgery');
  await expect(page.getByRole('columnheader', { name: 'Surgery' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'policy.read' }).getByTitle(description)).toHaveText('Nursing');

  await openRules();
  await rule.getByRole('button', { name: 'Deactivate' }).click();
  await expect(rule).toContainText('Inactive');
  await openMatrix();
  await expect(inMatrix).toHaveCount(0);

  await openRules();
  await rule.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(rule.getByText('Active', { exact: true })).toBeVisible();
  await openMatrix();
  await expect(inMatrix).toBeVisible();

  await openRules();
  page.once('dialog', (dialog) => dialog.accept());
  await rule.getByRole('button', { name: 'Delete' }).click();
  await expect(rule).toHaveCount(0);
  await openMatrix();
  await expect(inMatrix).toHaveCount(0);
});
