/**
 * The contract of a person, from its creation to its replacement, through the
 * pages only.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

test('a new contract ends the one before it, and the history keeps both', async ({ page }) => {
  const lastName = `Contract ${Date.now()}`;
  const person = `E2E ${lastName}`;
  await addEmployee(page, lastName, 'Surgery');
  const fullTime = `Full time ${person}`;
  const partTime = `Part time ${person}`;
  const row = (...cells: string[]) => page.getByRole('row', { name: cells.join(' ') });

  await page.goto('/admin/employment-contracts');
  for (const [name, hours] of [[fullTime, '40'], [partTime, '20']]) {
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Max hours / week').fill(hours);
    await page.getByRole('button', { name: 'Add contract' }).click();
    await expect(row(name, hours)).toBeVisible();
  }

  await page.getByLabel('Person', { exact: true }).selectOption({ label: person });
  await expect(page.getByText('This person has no contract on record.')).toBeVisible();
  await page.getByLabel('Contract', { exact: true }).selectOption({ label: fullTime });
  await page.getByLabel('In force from').fill(todayIso());
  await page.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(row(fullTime, todayIso(), 'still in force')).toBeVisible();

  await page.getByLabel('Contract', { exact: true }).selectOption({ label: partTime });
  await page.getByLabel('In force from').fill(todayIso(30));
  await page.getByLabel('Until (optional)').fill(todayIso(60));
  await expect(page.getByRole('status').filter({ hasText: `"${fullTime}" has no end` })).toContainText(
    `After ${todayIso(60)} this person has no contract.`
  );
  await page.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(row(partTime, todayIso(30), todayIso(60))).toBeVisible();

  await page.reload();
  await page.getByLabel('Person', { exact: true }).selectOption({ label: person });
  await expect(row(partTime, todayIso(30), todayIso(60))).toBeVisible();
  await expect(row(fullTime, todayIso(), todayIso(29))).toBeVisible();
});
