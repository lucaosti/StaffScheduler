/**
 * An approver who cannot answer hands a request to a colleague by name, and the
 * colleague decides it (#1213).
 *
 * The unit, its people and the accepted swap are made through the API: the
 * organization, account and swap specs prove those steps.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { adminPage, apiLogin, rowsOf } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

/** What a write through the API answers. */
async function send(page: Page, method: 'POST' | 'PUT' | 'PATCH', path: string, data: object): Promise<{ id: number }> {
  const response = await page.request.fetch(`/api/v1/${path}`, { method, data });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

test('a colleague decides the request the approver handed to them', async ({ browser }) => {
  test.slow();
  const name = `E2E delegation ${Date.now().toString(36)}`;
  const admin = await adminPage(browser);
  const { id: orgUnitId } = await send(admin, 'POST', 'org/units', { name });
  const { id: departmentId } = await send(admin, 'POST', 'departments', { name, orgUnitId });

  const addPerson = async (lastName: string) => {
    const account = { email: `${lastName}-${Date.now()}@example.invalid`, password: 'e2e-password-1' };
    const { id } = await send(admin, 'POST', 'users', {
      ...account,
      firstName: 'E2E',
      lastName,
      departmentIds: [departmentId],
    });
    const page = await (await browser.newContext()).newPage();
    expect((await apiLogin(page.request, account)).status()).toBe(200);
    return { id, page };
  };
  const approver = await addPerson('Approver');
  const deputy = await addPerson('Deputy');
  const requester = await addPerson('Requester');
  const colleague = await addPerson('Colleague');
  await send(admin, 'PUT', `org/units/${orgUnitId}`, { managerUserId: approver.id });
  const managerRole = (await rowsOf<{ id: number; name: string }>(admin, 'roles')).find((r) => r.name === 'Manager')!;
  await send(admin, 'POST', `roles/users/${approver.id}`, { roleId: managerRole.id });

  const days = [todayIso(20), todayIso(21)];
  const { id: scheduleId } = await send(admin, 'POST', 'schedules', {
    name,
    departmentId,
    startDate: days[0],
    endDate: days[1],
  });
  const assignShift = async (date: string, userId: number) => {
    const times = { startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 1 };
    const { id: shiftId } = await send(admin, 'POST', 'shifts', { scheduleId, departmentId, date, ...times });
    return (await send(admin, 'POST', 'assignments', { shiftId, userId })).id;
  };
  const requesterAssignmentId = await assignShift(days[0], requester.id);
  const targetAssignmentId = await assignShift(days[1], colleague.id);
  await send(admin, 'PATCH', `schedules/${scheduleId}/publish`, {});
  const { id: swapId } = await send(requester.page, 'POST', 'shift-swap', { requesterAssignmentId, targetAssignmentId });
  await send(colleague.page, 'POST', `shift-swap/${swapId}/respond`, { accepted: true });

  const request = (page: Page) => page.getByRole('row').filter({ hasText: `shift_swap_request #${swapId}` });
  await approver.page.goto('/approvals/pending');
  await request(approver.page).getByRole('button', { name: /^Expand details/ }).click();
  await approver.page.getByLabel('Delegate to team member').selectOption('E2E Deputy');
  await approver.page.getByRole('button', { name: 'Delegate', exact: true }).click();
  await expect(approver.page.getByText('No pending approvals for you.')).toBeVisible();

  await deputy.page.goto('/dashboard');
  await deputy.page.getByRole('button', { name: 'Notifications (1 unread)' }).click();
  await deputy.page.getByRole('menuitem').filter({ hasText: 'Approval requested' }).click();
  await request(deputy.page).getByRole('button', { name: /^Approve item/ }).click();
  await deputy.page.getByRole('dialog').getByRole('button', { name: 'Confirm approve' }).click();
  await expect(deputy.page.getByText('No pending approvals for you.')).toBeVisible();

  await requester.page.goto('/my-shifts');
  await expect(
    requester.page.getByRole('cell', { name: new Date(days[1]).toLocaleDateString('en-US'), exact: true })
  ).toBeVisible();
  for (const { page } of [approver, deputy, requester, colleague]) await page.context().close();
  await admin.context().close();
});
