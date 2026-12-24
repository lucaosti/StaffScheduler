/**
 * A unit borrows a person for one day: once its manager approves, they can be
 * put on the unit's shift of that day and on no other, until the loan is ended
 * (#1213).
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, login, MANAGER, newAccountPage } from './helpers';
import { addDepartment, assign, draftShift, openShift } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a borrowed person works for the unit on the day of the loan only', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const [lending, borrowing, dayAfter] = [`E2E lending ${id}`, `E2E borrowing ${id}`, `E2E day after ${id}`];
  const borrowed = `Borrowed-${id}`;
  const daysAhead = 12;
  const date = todayIso(daysAhead);

  const admin = await adminPage(browser);
  await addDepartment(admin, lending, 'Pediatrics');
  await addDepartment(admin, borrowing);
  await addDepartment(admin, dayAfter);
  await addEmployee(admin, borrowed, lending);
  await draftShift(admin, borrowing, daysAhead);
  await draftShift(admin, dayAfter, daysAhead + 1);

  const openLoans = async (page: Page) => {
    await page.goto('/org');
    await page.getByRole('button', { name: 'Loans', exact: true }).click();
  };
  const loan = (page: Page) => page.getByRole('row').filter({ hasText: borrowed });

  await openLoans(admin);
  await admin.getByLabel('Person', { exact: true }).selectOption({ label: `E2E ${borrowed}` });
  await admin.getByRole('combobox').filter({ hasText: 'From unit…' }).selectOption('Pediatrics');
  await admin.getByRole('combobox').filter({ hasText: 'To unit…' }).selectOption('Surgery');
  const days = admin.locator('form input[type="date"]');
  await days.first().fill(date);
  await days.last().fill(date);
  await admin.getByRole('button', { name: 'Request loan' }).click();
  await expect(loan(admin)).toContainText('pending');

  // Plans for Surgery alone, so only the loan brings the person within reach.
  const { page: planner } = await newAccountPage(browser, 'Manager', 'Surgery');
  const nobodyOffered = async (department: string) => {
    const panel = await openShift(planner, department, 'Staff');
    await panel.getByRole('button', { name: 'Assign someone' }).click();
    await expect(panel.getByText('Nobody is available for this shift')).toBeVisible();
  };
  await nobodyOffered(borrowing);

  const head = await (await browser.newContext()).newPage();
  await login(head, 'surgery.manager@demo.staffscheduler.local', MANAGER.password);
  await openLoans(head);
  await loan(head).getByRole('button', { name: 'Approve' }).click();
  await expect(loan(head)).toContainText('approved');

  await nobodyOffered(dayAfter);
  const panel = await openShift(planner, borrowing, 'Staff');
  await assign(panel, borrowed);

  // Taken off the shift, they are offered again until the loan ends.
  const person = panel.getByRole('listitem').filter({ hasText: borrowed });
  await person.getByRole('button', { name: 'Remove' }).click();
  await panel.getByRole('button', { name: 'Assign someone' }).click();
  await expect(person.getByRole('button', { name: 'Assign', exact: true })).toBeVisible();
  await loan(head).getByRole('button', { name: 'End loan' }).click();
  await expect(loan(head)).toContainText('ended');
  await nobodyOffered(borrowing);

  for (const page of [admin, planner, head]) await page.context().close();
});
