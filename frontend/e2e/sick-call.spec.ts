/**
 * A planner records a sick call, sees the shift it leaves open and gives it to
 * someone else; both people are told (#1213).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, draftShift, notice, openShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a sick call opens the shift, and someone else takes it', async ({ browser }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E sick ${id}`;
  const [sick, cover] = [`Sick-${id}`, `Cover-${id}`];
  const daysAhead = 10;
  const date = todayIso(daysAhead);

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  const sickAccount = await addEmployee(planner, sick, department);
  const coverAccount = await addEmployee(planner, cover, department);
  await draftShift(planner, department, daysAhead);
  await assign(await openShift(planner, department, 'Staff'), sick);
  await publish(planner, department);

  await planner.goto('/time-off');
  await planner.getByLabel('For', { exact: true }).selectOption(`E2E ${sick}`);
  const form = planner.getByRole('form', { name: 'Request' });
  await form.getByLabel('From', { exact: true }).fill(date);
  await form.getByLabel('To', { exact: true }).fill(date);
  await planner.getByLabel('Type', { exact: true }).selectOption('Sick');
  await planner.getByRole('button', { name: 'Record absence' }).click();
  const recorded = planner.getByRole('status').filter({ hasText: `Absence approved: ${date}.` });
  await expect(recorded).toContainText('Shifts that need someone else:');

  await recorded.getByRole('link', { name: `${date} 08:30–16:30 ${department}` }).click();
  const panel = planner.getByRole('dialog');
  await expect(panel.getByRole('listitem').filter({ hasText: sick })).toContainText('cancelled');
  await assign(panel, cover);
  await notice(planner, `E2E ${sick} is absent and no longer works: ${date} 08:30-16:30 ${department}`);

  const signIn = async ({ email, password }: { email: string; password: string }) => {
    const page = await (await browser.newContext()).newPage();
    await login(page, email, password);
    return page;
  };
  const sickPage = await signIn(sickAccount);
  await notice(sickPage, `An absence from ${date} to ${date} was recorded for you.`);
  await sickPage.goto('/my-shifts');
  await expect(sickPage.getByRole('row').filter({ hasText: department })).toContainText('cancelled');

  const coverPage = await signIn(coverAccount);
  await (await notice(coverPage, `Assigned to you: ${date} 08:30–16:30`)).click();
  await expect(coverPage).toHaveURL(/\/my-shifts$/);
  await expect(coverPage.getByRole('row').filter({ hasText: department })).toContainText('pending');

  for (const page of [planner, sickPage, coverPage]) await page.context().close();
});
