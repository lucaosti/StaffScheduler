/**
 * A policy that stops a manager, and the exception that lets them through
 * (#1178): the administrator locks a schedule, the manager cannot staff its
 * shift, asks for an exception, and can once the administrator approves it.
 *
 * The schedule is made through the API, far in the future, and the policy is
 * about that schedule only, so no other spec's data is involved.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type APIResponse, type Page } from '@playwright/test';
import { formatDate, todayIso } from '../src/utils/format';
import { adminPage, managerPage } from './helpers';

const API = process.env.REACT_APP_API_URL ?? 'http://localhost:3001/api/v1';
const PERSON = 'Anna Demo';

const dataOf = async (response: APIResponse) => {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
};

const openExceptions = async (page: Page) => {
  await page.goto('/policies');
  await page.getByRole('button', { name: 'Exceptions', exact: true }).click();
};

test('a manager staffs a locked shift once the exception is approved', async ({ browser }) => {
  test.slow();
  // One day per browser project and per retry: they share a database.
  const { project, retry } = test.info();
  const date = todayIso(300 + (project.name === 'webkit' ? 60 : 0) + retry * 7);
  const name = `E2E policy ${Date.now().toString(36)}`;
  const admin = await adminPage(browser);
  const manager = await managerPage(browser);

  const departments: Array<{ id: number; name: string }> = await dataOf(await admin.request.get(`${API}/departments`));
  const departmentId = departments.find((d) => d.name === 'Emergency')?.id;
  const { id: scheduleId } = await dataOf(
    await admin.request.post(`${API}/schedules`, { data: { name, departmentId, startDate: date, endDate: date } })
  );
  const { id: shiftId } = await dataOf(
    await admin.request.post(`${API}/shifts`, {
      data: { scheduleId, departmentId, date, startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 1, notes: name },
    })
  );

  await admin.goto('/policies');
  const policyForm = admin.locator('form').filter({ has: admin.getByRole('button', { name: 'Add', exact: true }) });
  await policyForm.getByLabel('Scope', { exact: true }).selectOption('schedule');
  await policyForm.getByLabel('Schedule', { exact: true }).selectOption(String(scheduleId));
  await policyForm.getByLabel('Key', { exact: true }).selectOption('manual_assignment_locked');
  const saved = admin.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/policies'));
  await policyForm.getByRole('button', { name: 'Add', exact: true }).click();
  const { id: policyId } = (await (await saved).json()).data;
  const policyRow = admin.getByRole('row').filter({ hasText: `Schedule: ${name}` });
  await expect(policyRow).toContainText('active');

  const panel = manager.getByRole('dialog');
  const assign = async () => {
    await manager.goto('/shifts');
    await manager.getByLabel('To', { exact: true }).fill(date);
    await manager.getByLabel('From', { exact: true }).fill(date);
    await manager.locator('.card', { hasText: name }).getByRole('button', { name: 'Shift actions' }).click();
    await manager.getByRole('menuitem', { name: 'Staff' }).click();
    await panel.getByRole('button', { name: 'Assign someone' }).click();
    await panel.getByRole('listitem').filter({ hasText: PERSON }).getByRole('button', { name: 'Assign', exact: true }).click();
  };
  await assign();
  await expect(panel.getByRole('alert')).toBeVisible();
  expect(await dataOf(await manager.request.get(`${API}/assignments?shiftId=${shiftId}`))).toEqual([]);

  await openExceptions(manager);
  const request = async () => {
    await manager.getByLabel('Policy', { exact: true }).selectOption(String(policyId));
    await manager.getByLabel('Person', { exact: true }).selectOption({ label: PERSON });
    await manager.getByLabel('Day of the shift').fill(date);
    await manager.getByLabel('Shift', { exact: true }).selectOption(String(shiftId));
    await manager.getByPlaceholder('Reason').fill(name);
    await manager.getByRole('button', { name: 'Request', exact: true }).click();
  };
  const exceptionRow = (page: Page) => page.getByRole('row').filter({ hasText: formatDate(date) });
  await request();
  await expect(exceptionRow(manager)).toContainText('pending');
  await expect(exceptionRow(manager)).toContainText(PERSON);
  await request();
  await expect(manager.getByText('This exception has already been requested and is waiting for a decision.')).toBeVisible();
  await expect(exceptionRow(manager)).toHaveCount(1);

  await openExceptions(admin);
  await exceptionRow(admin).getByRole('button', { name: 'Approve' }).click();
  await expect(exceptionRow(admin)).toContainText('approved');

  await assign();
  await expect(
    panel.getByRole('listitem').filter({ hasText: PERSON }).getByRole('button', { name: 'Remove' })
  ).toBeVisible();

  await admin.getByRole('button', { name: 'Policies', exact: true }).click();
  await policyRow.getByRole('button', { name: 'Delete' }).click();
  await admin.getByRole('dialog', { name: 'Delete policy' }).getByRole('button', { name: 'Confirm' }).click();
  await expect(policyRow).toHaveCount(0);
});
