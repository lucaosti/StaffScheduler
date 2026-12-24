/**
 * What a person does for themselves, through the pages only: days they cannot
 * work, an open shift, and leave they no longer need. The department is the
 * test's own, so its shifts and people meet no other spec.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { ADMIN_STATE_FILE, addEmployee, apiLogin } from './helpers';
import { addDepartment, draftShift, publish } from './planning';

test.use({ storageState: ADMIN_STATE_FILE });

test('a person declares days, takes an open shift and withdraws leave', async ({ page, browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const lastName = `Self ${id}`;
  const department = `E2E self-service ${id}`;
  const shiftDay = todayIso(5);
  const declared = `${todayIso(10)} → ${todayIso(11)}`;
  const leave = `${todayIso(15)} → ${todayIso(16)}`;

  await addDepartment(page, department);
  const account = await addEmployee(page, lastName, department);
  await draftShift(page, department, 5);
  await publish(page, department);

  const person = await (await browser.newContext({ storageState: undefined })).newPage();
  expect((await apiLogin(person.request, account)).status()).toBe(200);

  await person.goto('/my-shifts');
  await person.getByRole('listitem').filter({ hasText: shiftDay }).getByRole('button', { name: 'Take shift' }).click();
  await expect(person.getByRole('row').filter({ hasText: department }).filter({ hasText: 'confirmed' })).toBeVisible();
  await expect(person.getByText('No shift needs people right now.')).toBeVisible();

  await person.goto('/time-off');
  await person.getByRole('button', { name: 'Declare days' }).click();
  const declareModal = person.getByRole('dialog', { name: 'Declare days' });
  await declareModal.getByLabel('From').fill(todayIso(10));
  await declareModal.getByLabel('To', { exact: true }).fill(todayIso(11));
  await declareModal.getByRole('button', { name: 'Save' }).click();
  await expect(person.getByRole('listitem').filter({ hasText: declared })).toBeVisible();

  // Whoever plans them can undo it, and records the leave they later withdraw.
  await page.goto('/time-off');
  const teamDays = page.getByRole('listitem').filter({ hasText: `E2E ${lastName}` });
  await expect(teamDays).toContainText(declared);
  await teamDays.getByRole('button', { name: 'Remove' }).click();
  await expect(teamDays).toHaveCount(0);
  await page.getByLabel('For', { exact: true }).selectOption({ label: `E2E ${lastName}` });
  const form = page.getByRole('form', { name: 'Request' });
  await form.getByLabel('From', { exact: true }).fill(todayIso(15));
  await form.getByLabel('To', { exact: true }).fill(todayIso(16));
  await page.getByRole('button', { name: 'Record absence' }).click();
  await expect(page.getByRole('status').filter({ hasText: `Absence approved: ${leave}` })).toBeVisible();

  await person.reload();
  await expect(person.getByText('You have declared no days.')).toBeVisible();
  const request = person.getByRole('row').filter({ hasText: leave });
  await expect(request).toContainText('approved');
  await request.getByRole('button', { name: 'Withdraw' }).click();
  await person.getByRole('dialog', { name: 'Withdraw this time off?' }).getByRole('button', { name: 'Withdraw' }).click();
  await expect(request).toContainText('cancelled');
});
