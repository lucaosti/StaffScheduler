/**
 * The attendance journey: an employee punches in and out, their manager
 * corrects and approves the record, closes the period and exports the hours.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { employeePage, managerPage } from './helpers';

/** The `data.id` of the next successful POST to the path ending in `path`. */
const createdId = async (page: Page, path: string): Promise<number> => {
  const response = await page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(path));
  expect(response.status()).toBe(201);
  return (await response.json()).data.id;
};

test('a punch is corrected, approved, closed in a period and exported', async ({ browser }) => {
  // The browser projects and the retries share one database, and a day can be
  // closed only once: each run works on a day of its own, in the past because
  // a period can be closed only after its last day.
  const { project, retry } = test.info();
  const date = new Date();
  date.setDate(date.getDate() - 14 - (project.name === 'webkit' ? 28 : 0) - retry * 14);
  const day = date.toISOString().slice(0, 10);

  const employee = await employeePage(browser);
  await employee.context().grantPermissions(['geolocation']);
  await employee.context().setGeolocation({ latitude: 45, longitude: 9 });
  await employee.goto('/attendance');
  const [recordId] = await Promise.all([
    createdId(employee, '/attendance/clock-in'),
    employee.getByRole('button', { name: 'Clock in' }).click(),
  ]);
  await employee.getByRole('button', { name: 'Clock out' }).click();
  await expect(employee.getByRole('button', { name: 'Clock in' })).toBeVisible();

  const manager = await managerPage(browser);
  await manager.goto('/attendance');
  await manager.getByRole('button', { name: `Correct record ${recordId}`, exact: true }).click();
  const form = manager.getByRole('dialog', { name: 'Correct the times' });
  await form.getByLabel('Clock in').fill(`${day}T08:00`);
  await form.getByLabel('Clock out').fill(`${day}T17:30`);
  await form.getByLabel('Reason').fill('Forgot to punch that day');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();

  const approve = manager.getByRole('button', { name: `Approve record ${recordId}`, exact: true });
  await approve.click();
  await expect(approve).toBeHidden();

  await manager.getByLabel('Org unit').selectOption('Emergency Department');
  await manager.getByLabel('First day').fill(day);
  await manager.getByLabel('Last day').fill(day);
  await expect(manager.getByRole('row', { name: /Anna Demo 9\.50 0\.00 9\.50/ })).toBeVisible();

  const [periodId] = await Promise.all([
    createdId(manager, '/attendance/periods'),
    manager.getByRole('button', { name: 'Close period' }).click(),
  ]);
  // Requested instead of clicked: Playwright's WebKit shows an attachment as a page.
  const link = manager.locator(`a[href$="/attendance/periods/${periodId}/export"]`);
  const file = await manager.request.get((await link.getAttribute('href'))!);
  expect(file.status()).toBe(200);
  expect(file.headers()['content-disposition']).toMatch(/^attachment; filename="timesheet_/);
  expect(await file.text()).toContain(`Anna Demo,${day},${day},9.5,0,9.5,0,`);
});
