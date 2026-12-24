/**
 * A skill required on a shift decides who can be picked for it, through the pages
 * only.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';
import { addDepartment, draftShift, openShift } from './planning';

test.use({ storageState: ADMIN_STATE_FILE });

test('only people who hold the required skill at its level can be picked', async ({ page }) => {
  test.slow();
  const stamp = Date.now();
  const skill = `E2E skill ${stamp}`;
  const department = `E2E skills ${stamp}`;
  const [qualified, belowLevel, unskilled] = [`Qualified ${stamp}`, `Below ${stamp}`, `Unskilled ${stamp}`];
  await addDepartment(page, department);
  await page.goto('/admin/skills');
  await page.getByLabel('Name', { exact: true }).fill(skill);
  await page.getByRole('button', { name: 'Add skill' }).click();
  await expect(page.getByRole('cell', { name: skill })).toBeVisible();

  const giveSkill = async (lastName: string, level: string) => {
    await page.getByRole('button', { name: `Skills of E2E ${lastName}` }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Skill', { exact: true }).selectOption({ label: skill });
    await dialog.getByLabel('Level', { exact: true }).selectOption(level);
    await dialog.getByRole('button', { name: 'Add skill' }).click();
    await expect(dialog.getByLabel(`Level of ${skill}`)).toHaveValue(level);
  };
  await addEmployee(page, qualified, department);
  await giveSkill(qualified, '3');
  await addEmployee(page, belowLevel, department);
  await giveSkill(belowLevel, '1');
  await addEmployee(page, unskilled, department);

  await draftShift(page, department, 10);
  const editor = await openShift(page, department, 'Edit');
  await editor.getByLabel('Add a required skill').selectOption({ label: skill });
  await editor.getByRole('group', { name: skill }).getByLabel('Everyone: at least level').selectOption('2');
  await editor.getByRole('button', { name: 'Update Shift' }).click();
  await expect(page.getByText('Shift updated.')).toBeVisible();

  const panel = await openShift(page, department, 'Staff');
  await panel.getByRole('button', { name: 'Assign someone' }).click();
  const offered = (lastName: string) => panel.getByRole('listitem').filter({ hasText: lastName });
  await expect(offered(qualified)).toBeVisible();
  for (const lastName of [belowLevel, unskilled]) {
    await expect(offered(lastName)).toContainText('they lack a required skill that day, or hold it at too low a level');
    await expect(offered(lastName).getByRole('button', { name: 'Assign', exact: true })).toBeDisabled();
  }

  await offered(qualified).getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(offered(qualified).getByRole('button', { name: 'Remove' })).toBeVisible();
});
