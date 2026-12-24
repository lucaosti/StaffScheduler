/**
 * A skill required on a shift decides who can be picked for it, through the pages
 * only.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';

test.use({ storageState: ADMIN_STATE_FILE });

test('only people who hold the required skill at its level can be picked', async ({ page }) => {
  test.slow();
  const stamp = Date.now();
  const skill = `E2E skill ${stamp}`;
  const [qualified, belowLevel, unskilled] = [`Qualified ${stamp}`, `Below ${stamp}`, `Unskilled ${stamp}`];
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
  await addEmployee(page, qualified, 'Surgery');
  await giveSkill(qualified, '3');
  await addEmployee(page, belowLevel, 'Surgery');
  await giveSkill(belowLevel, '1');
  await addEmployee(page, unskilled, 'Surgery');

  // Far from the weeks of the other specs; everybody added here is new, so
  // the two browser projects may share the day.
  const date = todayIso(600);
  await page.goto('/schedule');
  await page.getByTestId('open-create-schedule').click();
  const scheduleModal = page.getByRole('dialog', { name: 'Create Schedule' });
  await scheduleModal.getByLabel(/^name/i).fill(skill);
  await scheduleModal.getByLabel(/start date/i).fill(date);
  await scheduleModal.getByLabel(/end date/i).fill(date);
  await scheduleModal.getByLabel(/^department/i).selectOption({ label: 'Surgery' });
  await scheduleModal.getByRole('button', { name: /create schedule/i }).click();
  await expect(scheduleModal).toBeHidden();

  await page.goto('/shifts');
  await page.getByRole('button', { name: 'Add New Shift' }).click();
  const shiftModal = page.getByRole('dialog', { name: 'Add New Shift' });
  await shiftModal.getByLabel('Schedule *').selectOption({ label: skill });
  await shiftModal.getByLabel('Department *').selectOption({ label: 'Surgery' });
  await shiftModal.getByLabel('Date *').fill(date);
  await shiftModal.getByLabel('Start Time *').fill('08:00');
  await shiftModal.getByLabel('End Time *').fill('16:00');
  await shiftModal.getByLabel('Add a required skill').selectOption({ label: skill });
  await shiftModal.getByRole('group', { name: skill }).getByLabel('Everyone: at least level').selectOption('2');
  await shiftModal.getByLabel('Notes').fill(skill);
  await shiftModal.getByRole('button', { name: 'Create Shift' }).click();
  await expect(shiftModal).toBeHidden();

  await page.locator('.card', { hasText: skill }).getByRole('button', { name: 'Shift actions' }).click();
  await page.getByRole('menuitem', { name: 'Staff' }).click();
  const panel = page.getByRole('dialog');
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
