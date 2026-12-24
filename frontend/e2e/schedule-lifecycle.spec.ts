/**
 * The core loop of the product (#769): a manager creates a schedule, adds
 * shifts, generates, reviews and publishes, and the person who got the shift
 * finds it under "My shifts".
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { MANAGER, login, managerPage } from './helpers';

const API = process.env.REACT_APP_API_URL ?? 'http://localhost:3001/api/v1';

test('a manager plans a week and the assigned person sees the shift', async ({ browser }) => {
  test.slow();
  // One week per browser project and per retry: they share a database.
  // Weeks 60 to 81 and 120 to 141 days ahead belong to schedule.spec.ts.
  const { project, retry } = test.info();
  const offset = 90 + (project.name === 'webkit' ? 60 : 0) + retry * 14;
  const date = todayIso(offset);
  const shiftDay = new Date(`${date}T00:00:00`);
  const name = `E2E lifecycle ${Date.now().toString(36)}`;
  const page = await managerPage(browser);

  await page.goto('/schedule');
  await page.getByTestId('open-create-schedule').click();
  const createModal = page.getByRole('dialog', { name: 'Create Schedule' });
  await createModal.getByLabel(/^name/i).fill(name);
  await createModal.getByLabel(/start date/i).fill(date);
  await createModal.getByLabel(/end date/i).fill(todayIso(offset + 6));
  await createModal.getByLabel(/^department/i).selectOption({ label: 'Emergency' });
  await createModal.getByRole('button', { name: /create schedule/i }).click();
  await expect(createModal).toBeHidden();

  await page.goto('/shifts');
  for (const day of [date, todayIso(offset + 2)]) {
    await page.getByRole('button', { name: 'Add New Shift' }).click();
    const shiftModal = page.getByRole('dialog', { name: 'Add New Shift' });
    await shiftModal.getByLabel('Schedule *').selectOption({ label: name });
    await shiftModal.getByLabel('Department *').selectOption({ label: 'Emergency' });
    await shiftModal.getByLabel('Date *').fill(day);
    await shiftModal.getByLabel('Start Time *').fill('08:30');
    await shiftModal.getByLabel('End Time *').fill('16:30');
    await shiftModal.getByRole('button', { name: 'Create Shift' }).click();
    await expect(shiftModal).toBeHidden();
  }

  await page.goto('/schedule');
  const card = page.locator('.card', { has: page.getByRole('heading', { name, exact: true }) });
  await card.getByRole('button', { name: 'Generate' }).click();
  const finished = page.waitForResponse(
    async (res) =>
      res.request().method() === 'GET' &&
      /\/schedules\/\d+\/optimization$/.test(res.url()) &&
      (await res.json()).data?.state === 'completed',
    { timeout: 90_000 }
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Generate' }).click();
  const run = await finished;

  // Which engine ran is not this test's business; that the page says so is.
  const { engine, degraded } = (await run.json()).data.result;
  const report = degraded ? 'generated as a DRAFT' : engine === 'greedy' ? 'greedy draft engine' : 'optimal engine';
  await expect(page.getByRole('alert').filter({ hasText: report })).toBeVisible();

  const scheduleId = run.url().match(/schedules\/(\d+)/)![1];
  const response = await page.request.get(`${API}/assignments?scheduleId=${scheduleId}`);
  const assignments: Array<{ shiftDate: string; userName: string; userEmail: string }> = (await response.json()).data;
  expect(assignments).toHaveLength(2);
  const [assigned] = assignments.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));

  // The grid opens on the current week, and weeks start on Sunday.
  const weeksAhead = Math.floor((new Date().getDay() + offset) / 7);
  for (let week = 0; week < weeksAhead; week++) await page.locator('button:has(.bi-chevron-right)').click();
  const heading = shiftDay.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
  const column = (await page.getByRole('columnheader').allTextContents()).indexOf(heading);
  const row = page.getByRole('row').filter({ hasText: date }).filter({ hasText: '08:30 - 16:30' });
  await expect(row.getByRole('cell').nth(column)).toHaveText(assigned.userName);

  await card.getByRole('button', { name: 'Publish' }).click();
  await expect(card.getByText('published', { exact: true })).toBeVisible();

  const employeePage = await (await browser.newContext()).newPage();
  await login(employeePage, assigned.userEmail, MANAGER.password); // every seeded account has the same one
  await employeePage.goto('/my-shifts');
  await expect(
    employeePage.getByRole('row').filter({ hasText: shiftDay.toLocaleDateString('en-US', { dateStyle: 'medium' }) }).filter({ hasText: '08:30' })
  ).toBeVisible();
});
