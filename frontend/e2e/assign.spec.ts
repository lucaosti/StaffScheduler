/**
 * A planner puts a person on a shift from the shift panel (#1168).
 *
 * The shift is made through the API, far in the future, so somebody is always
 * available and no other spec's data is involved.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type APIResponse } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';
import { chooseDepartment } from './planning';

const API = process.env.REACT_APP_API_URL ?? 'http://localhost:3001/api/v1';

test.use({ storageState: ADMIN_STATE_FILE });

const dataOf = async (response: APIResponse) => {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
};

test('a planner assigns a person to a shift from the panel', async ({ page }) => {
  // One day per browser project and per retry: they share a database.
  const { project, retry } = test.info();
  const day = new Date();
  day.setDate(day.getDate() + 400 + (project.name === 'webkit' ? 60 : 0) + retry * 7);
  const date = day.toISOString().slice(0, 10);
  const notes = `E2E assign ${Date.now().toString(36)}`;

  await page.goto('/shifts');
  const departments: Array<{ id: number; name: string }> = await dataOf(await page.request.get(`${API}/departments`));
  const departmentId = departments.find((d) => d.name === 'Surgery')?.id;
  const { id: scheduleId } = await dataOf(
    await page.request.post(`${API}/schedules`, { data: { name: notes, departmentId, startDate: date, endDate: date } })
  );
  const { id: shiftId } = await dataOf(
    await page.request.post(`${API}/shifts`, {
      data: { scheduleId, departmentId, date, startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 1, notes },
    })
  );

  await page.reload();
  await chooseDepartment(page, 'Surgery');
  await page.getByLabel('To', { exact: true }).fill(date);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.locator('.card', { hasText: notes }).getByRole('button', { name: 'Shift actions' }).click();
  await page.getByRole('menuitem', { name: 'Staff' }).click();

  const panel = page.getByRole('dialog');
  await panel.getByRole('button', { name: 'Assign someone' }).click();
  const candidate = panel.getByRole('listitem').first();
  const person = (await candidate.locator('span').first().textContent()) as string;
  await candidate.getByRole('button', { name: 'Assign', exact: true }).click();

  await expect(panel.getByRole('listitem').filter({ hasText: person }).getByRole('button', { name: 'Remove' })).toBeVisible();
  await expect(page.locator('.card', { hasText: notes })).toContainText('Staffed');
  const assignments = await dataOf(await page.request.get(`${API}/assignments?shiftId=${shiftId}`));
  expect(assignments).toEqual([expect.objectContaining({ userName: person, status: 'pending' })]);
});
