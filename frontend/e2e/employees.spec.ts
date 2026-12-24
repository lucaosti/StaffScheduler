/**
 * The employee list reaches everyone, and a person's skills can be edited.
 *
 * The demo seed holds more people than fit on one page (#943).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

test('the second page lists people the first did not', async ({ page }) => {
  await page.goto('/employees');
  const firstRow = page.getByRole('table').getByRole('row').nth(1);
  const firstPerson = await firstRow.innerText();

  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(firstRow).not.toHaveText(firstPerson, { useInnerText: true });
});

test('a skill given to a person is still there after a reload', async ({ page }) => {
  const openSkills = async () => {
    await page.goto('/employees');
    await page.getByRole('button', { name: /^Skills of / }).first().click();
    return page.getByRole('dialog');
  };
  let dialog = await openSkills();
  const picker = dialog.getByLabel('Skill', { exact: true });
  await expect(picker).toBeEnabled();
  const skill = (await picker.locator('option').nth(1).textContent()) as string;
  await picker.selectOption({ label: skill });
  await dialog.getByLabel('Level', { exact: true }).selectOption('3');
  await dialog.getByRole('button', { name: 'Add skill' }).click();
  await expect(dialog.getByLabel(`Level of ${skill}`)).toHaveValue('3');

  dialog = await openSkills();
  await expect(dialog.getByLabel(`Level of ${skill}`)).toHaveValue('3');
  await dialog.getByRole('button', { name: `Remove ${skill}` }).click();
  await expect(dialog.getByLabel(`Level of ${skill}`)).toBeHidden();
});
