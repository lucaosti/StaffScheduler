/**
 * What a person prefers decides who works (#1035): of two people equal in
 * everything else, whoever gets the shift says they avoid that morning, and
 * the next generation gives it to the other.
 *
 * Asking the person who was chosen is what proves the preference decided.
 * The department and the people are this spec's own.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { adminPage, login, managerPage } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a stated preference decides which of two equal people gets the shift', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const name = `E2E preferences ${id}`; // of the department and of its schedule
  const date = todayIso(30);
  const password = 'set-for-them-1';
  const people = ['Ada', 'Bruno'].map((firstName) => ({
    firstName,
    fullName: `${firstName} ${id}`,
    email: `${firstName.toLowerCase()}-${id}@example.invalid`,
  }));

  const admin = await adminPage(browser);
  await admin.goto('/org');
  await admin.getByRole('button', { name: 'Departments', exact: true }).click();
  await admin.getByRole('button', { name: 'New department' }).click();
  const departmentModal = admin.getByRole('dialog', { name: 'New department' });
  await departmentModal.getByLabel('Name', { exact: true }).fill(name);
  // A manager sees the departments they head: this is the account of `managerPage`.
  await departmentModal.getByLabel('Manager', { exact: true }).selectOption({ label: 'Mara Demo' });
  await departmentModal.getByLabel('Org unit').selectOption({ label: 'Surgery' });
  await departmentModal.getByRole('button', { name: 'Save' }).click();
  await expect(departmentModal).toBeHidden();

  await admin.goto('/employees');
  for (const { firstName, email } of people) {
    await admin.getByRole('button', { name: 'Add Employee' }).click();
    await admin.getByLabel('Employee ID *', { exact: true }).fill(`${firstName}-${id}`);
    await admin.getByLabel('Email *', { exact: true }).fill(email);
    await admin.getByLabel('Set an initial password').check();
    await admin.getByLabel('Initial password', { exact: true }).fill(password);
    await admin.getByLabel('First Name *', { exact: true }).fill(firstName);
    await admin.getByLabel('Last Name *', { exact: true }).fill(id);
    await admin.getByLabel('Department', { exact: true }).selectOption({ label: name });
    await admin.getByRole('button', { name: 'Create Employee' }).click();
    await expect(admin.getByRole('heading', { name: 'Add New Employee' })).toBeHidden();
  }
  await admin.context().close();

  const manager = await managerPage(browser);
  await manager.goto('/schedule');
  await manager.getByTestId('open-create-schedule').click();
  const scheduleModal = manager.getByRole('dialog', { name: 'Create Schedule' });
  await scheduleModal.getByLabel('Name *').fill(name);
  await scheduleModal.getByLabel('Start Date *').fill(date);
  await scheduleModal.getByLabel('End Date *').fill(date);
  await scheduleModal.getByLabel('Department *').selectOption({ label: name });
  await scheduleModal.getByRole('button', { name: 'Create Schedule' }).click();
  await expect(scheduleModal).toBeHidden();

  await manager.goto('/shifts');
  await manager.getByRole('button', { name: 'Add New Shift' }).click();
  const shiftModal = manager.getByRole('dialog', { name: 'Add New Shift' });
  await shiftModal.getByLabel('Schedule *').selectOption({ label: name });
  await shiftModal.getByLabel('Department *').selectOption({ label: name });
  await shiftModal.getByLabel('Date *').fill(date);
  await shiftModal.getByLabel('Start Time *').fill('07:00');
  await shiftModal.getByLabel('End Time *').fill('15:00');
  await shiftModal.getByRole('button', { name: 'Create Shift' }).click();
  await expect(shiftModal).toBeHidden();

  /** Generates the schedule and leaves the shift's staff open, one person in it. */
  const generate = async () => {
    await manager.goto('/schedule');
    const schedule = manager.locator('.card', { has: manager.getByRole('heading', { name, exact: true }) });
    await schedule.getByRole('button', { name: 'Generate' }).click();
    await manager.getByRole('dialog').getByRole('button', { name: 'Generate' }).click();
    // Both engines follow a preference, so either may have run.
    await expect(manager.getByRole('alert').filter({ hasText: 'Schedule generat' })).toBeVisible({ timeout: 90_000 });

    await manager.goto('/shifts');
    const shift = manager.locator('.card', { has: manager.getByRole('heading', { name: `${name} ${date}` }) });
    await shift.getByRole('button', { name: 'Shift actions' }).click();
    await manager.getByRole('menuitem', { name: 'Staff' }).click();
    const staff = manager.getByRole('dialog').getByRole('listitem');
    await expect(staff).toHaveCount(1);
    return staff;
  };

  const staff = await generate();
  const [first, second] = (await staff.innerText()).includes(people[0].fullName) ? people : [...people].reverse();
  await expect(staff).toContainText(first.fullName);
  // A new generation keeps whoever is already on a shift.
  await staff.getByRole('button', { name: 'Remove' }).click();
  await expect(staff).toHaveCount(0);

  await login(page, first.email, password);
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Work Preferences' }).click();
  const weekday = new Date(`${date}T00:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
  await page.getByLabel(`${weekday}, Morning`).selectOption({ label: 'Avoided' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Shift preferences saved.')).toBeVisible();

  await expect(await generate()).toContainText(second.fullName);
  await manager.context().close();
});
