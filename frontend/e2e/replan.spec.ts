/**
 * Re-planning a published schedule from the UI (#1025): the run changes nothing
 * by itself, it opens a proposal naming who would be added and removed, and
 * applying that proposal is what staffs the shift.
 *
 * The schedule is made through the API, with one unstaffed shift far in the
 * future, so the solver answers at once and no other spec's data is involved.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type APIResponse } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';

const API = process.env.REACT_APP_API_URL ?? 'http://localhost:3001/api/v1';

test.use({ storageState: ADMIN_STATE_FILE });

const dataOf = async (response: APIResponse) => {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
};

test('a planner rejects a re-plan with a reason, then applies the next one', async ({ page }) => {
  // One week per browser project and per retry: they share a database.
  const { project, retry } = test.info();
  const start = new Date();
  start.setDate(start.getDate() + 200 + (project.name === 'webkit' ? 60 : 0) + retry * 14);
  const date = start.toISOString().slice(0, 10);
  start.setDate(start.getDate() + 6);
  const endDate = start.toISOString().slice(0, 10);
  const name = `E2E re-plan ${Date.now().toString(36)}`;

  await page.goto('/schedule');
  const departments: Array<{ id: number; name: string }> = await dataOf(await page.request.get(`${API}/departments`));
  const departmentId = departments.find((d) => d.name === 'Surgery')?.id;
  const { id: scheduleId } = await dataOf(
    await page.request.post(`${API}/schedules`, { data: { name, departmentId, startDate: date, endDate } })
  );
  await dataOf(
    await page.request.post(`${API}/shifts`, {
      data: { scheduleId, departmentId, date, startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 1 },
    })
  );
  await dataOf(await page.request.patch(`${API}/schedules/${scheduleId}/publish`));
  const assignments = async () => dataOf(await page.request.get(`${API}/assignments?scheduleId=${scheduleId}`));

  await page.reload();
  const card = page.locator('.card', { has: page.getByRole('heading', { name }) });
  const generate = async () => {
    await card.getByRole('button', { name: 'Generate' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Generate' }).click();
  };
  await generate();

  const review = page.getByRole('dialog', { name: 'Proposed re-plan' });
  await expect(review.getByText('Added (1)')).toBeVisible({ timeout: 45_000 });
  await expect(review.getByText('Removed (0)')).toBeVisible();
  await expect(review.getByRole('listitem')).toHaveText(/ Demo, .* 08:00 to 16:00$/);
  await review.getByLabel(/^Reason/).fill(`Too late for ${name}`);
  await review.getByRole('button', { name: 'Reject plan' }).click();
  await expect(page.getByText('Re-plan rejected.')).toBeVisible();
  expect(await assignments()).toHaveLength(0);

  await generate();
  await expect(review.getByText('Added (1)')).toBeVisible({ timeout: 45_000 });
  await review.getByRole('button', { name: 'Apply plan' }).click();
  await expect(review).toBeHidden();
  await expect(page.getByText('Re-plan applied.')).toBeVisible();
  expect(await assignments()).toHaveLength(1);

  await card.getByRole('button', { name: 'Review re-plan' }).click();
  await expect(review.getByText(/no re-plan is waiting/i)).toBeVisible();

  await page.goto('/admin/audit-logs');
  await page.getByLabel('Action', { exact: true }).fill('schedule.replan_reject');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  const entry = page.getByRole('row', { name: new RegExp(`schedule #${scheduleId}\\b`) });
  await entry.getByRole('button', { name: /^Expand entry/ }).click();
  await expect(page.getByText(`Too late for ${name}`)).toBeVisible();
});
