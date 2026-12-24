/**
 * The planner's steps that several journeys start with (#1213), all through the
 * pages. Each journey has a department of its own, with one schedule of the same
 * name and one shift, so it can use a near date without meeting other data.
 *
 * @author Luca Ostinelli
 */

import { expect, type Locator, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';

/** Adds the department `name`, in a unit of the demo organization. */
export async function addDepartment(planner: Page, name: string): Promise<void> {
  await planner.goto('/org');
  await planner.getByRole('button', { name: 'Departments', exact: true }).click();
  await planner.getByRole('button', { name: 'New department' }).click();
  const dialog = planner.getByRole('dialog', { name: 'New department' });
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Org unit').selectOption('Surgery');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(planner.getByRole('row').filter({ hasText: name })).toBeVisible();
}

/** Drafts a week for the department `name`, with one shift from 08:30 to 16:30 on its first day, `daysAhead` days from today. */
export async function draftShift(planner: Page, name: string, daysAhead: number): Promise<void> {
  const date = todayIso(daysAhead);
  await planner.goto('/schedule');
  await planner.getByTestId('open-create-schedule').click();
  const schedule = planner.getByRole('dialog', { name: 'Create Schedule' });
  await schedule.getByLabel('Name *').fill(name);
  await schedule.getByLabel('Start Date *').fill(date);
  await schedule.getByLabel('End Date *').fill(todayIso(daysAhead + 6));
  await schedule.getByLabel('Department *').selectOption(name);
  await schedule.getByRole('button', { name: /create schedule/i }).click();
  await expect(schedule).toBeHidden();

  await planner.goto('/shifts');
  await planner.getByRole('button', { name: 'Add New Shift' }).click();
  const shift = planner.getByRole('dialog', { name: 'Add New Shift' });
  await shift.getByLabel('Schedule *').selectOption(name);
  await shift.getByLabel('Department *').selectOption(name);
  await shift.getByLabel('Date *').fill(date);
  await shift.getByLabel('Start Time *').fill('08:30');
  await shift.getByLabel('End Time *').fill('16:30');
  await shift.getByRole('button', { name: 'Create Shift' }).click();
  await expect(shift).toBeHidden();
}

/** Opens the editor or the staffing panel of the department's only shift. */
export async function openShift(planner: Page, department: string, action: 'Edit' | 'Staff'): Promise<Locator> {
  await planner.goto('/shifts');
  await planner.locator('.card', { hasText: department }).getByRole('button', { name: 'Shift actions' }).click();
  await planner.getByRole('menuitem', { name: action }).click();
  return planner.getByRole('dialog');
}

/** Assigns the person with this last name in the open staffing panel. */
export async function assign(panel: Locator, lastName: string): Promise<void> {
  await panel.getByRole('button', { name: 'Assign someone' }).click();
  const person = panel.getByRole('listitem').filter({ hasText: lastName });
  await person.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(person).toContainText('pending');
}

export async function publish(planner: Page, name: string): Promise<void> {
  await planner.goto('/schedule');
  const card = planner.locator('.card', { has: planner.getByRole('heading', { name, exact: true }) });
  await card.getByRole('button', { name: 'Publish' }).click();
  await expect(card.getByText('published', { exact: true })).toBeVisible();
}

/** The notification saying `text`, in the opened bell menu. Some are written just after the action is answered. */
export async function notice(page: Page, text: string): Promise<Locator> {
  const item = page.getByRole('menuitem').filter({ hasText: text });
  await page.goto('/dashboard');
  await expect(async () => {
    await page.reload();
    await page.getByRole('button', { name: /^Notifications/ }).click();
    await expect(item).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return item;
}
