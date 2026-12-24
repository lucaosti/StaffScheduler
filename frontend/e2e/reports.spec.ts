/**
 * A manager's side of a missing punch, and what Reports then shows: the punch
 * without a shift, the rule a refused assignment would have broken, and the
 * skills of a department.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type APIResponse } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, apiLogin, rowsOf } from './helpers';

const idOf = async (response: APIResponse): Promise<number> => {
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()).data.id;
};

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a missing punch is added and approved, and the reports show what to look into', async ({ browser }) => {
  const lastName = `Reports ${Date.now()}`;
  const yesterday = todayIso(-1);
  const admin = await adminPage(browser);
  const account = await addEmployee(admin, lastName, 'Surgery');

  await admin.goto('/attendance');
  await admin.getByRole('button', { name: 'Add a missing punch' }).click();
  const form = admin.getByRole('dialog', { name: 'Add a missing punch' });
  await form.getByLabel('Person').selectOption({ label: `E2E ${lastName}` });
  await form.getByLabel('Clock in').fill(`${yesterday}T08:00`);
  await form.getByLabel('Clock out').fill(`${yesterday}T12:00`);
  await form.getByLabel('Reason').fill('Forgot to punch');
  const [added] = await Promise.all([
    admin.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/attendance')),
    form.getByRole('button', { name: 'Save' }).click(),
  ]);
  expect(added.status()).toBe(201);
  const approve = admin.getByRole('button', { name: `Approve record ${(await added.json()).data.id}`, exact: true });
  await approve.click();
  await expect(approve).toBeHidden();

  const employee = await (await browser.newContext()).newPage();
  expect((await apiLogin(employee.request, account)).status()).toBe(200);
  await employee.goto('/attendance');
  await expect(employee.getByRole('cell', { name: 'approved' })).toBeVisible();

  // Two shifts of one day with two hours between them, far from other specs' days.
  const date = todayIso(500 + test.info().retry * 7);
  const departments = await rowsOf<{ id: number; name: string }>(admin, 'departments');
  const departmentId = departments.find((d) => d.name === 'Surgery')!.id;
  const people = await rowsOf<{ id: number; email: string }>(admin, 'employees');
  const userId = people.find((p) => p.email === account.email)!.id;
  const scheduleId = await idOf(
    await admin.request.post('/api/v1/schedules', {
      data: { name: lastName, departmentId, startDate: date, endDate: date },
    })
  );
  const assign = async (startTime: string, endTime: string) => {
    const shiftId = await idOf(
      await admin.request.post('/api/v1/shifts', {
        data: { scheduleId, departmentId, date, startTime, endTime, minStaff: 1, maxStaff: 1 },
      })
    );
    return admin.request.post('/api/v1/assignments', { data: { shiftId, userId } });
  };
  expect((await assign('08:00', '16:00')).status()).toBe(201);
  expect((await assign('18:00', '22:00')).ok()).toBe(false);

  await admin.goto('/reports');
  await admin.getByLabel('From', { exact: true }).fill(yesterday);
  await expect(
    admin.getByRole('region', { name: 'Unusual punches' }).getByRole('row', { name: `E2E ${lastName}` })
  ).toContainText('No assigned shift');
  await expect(
    admin.getByRole('region', { name: 'Broken working-time rules' }).getByRole('cell', { name: 'Rest between shifts' })
  ).toBeVisible();
  const skills = admin.getByRole('region', { name: 'Skills needed and available' });
  await skills.getByLabel('Department').selectOption({ label: 'Surgery' });
  await expect(skills.getByRole('row', { name: /^Surgery Assist [1-9]/ })).toBeVisible();
});
