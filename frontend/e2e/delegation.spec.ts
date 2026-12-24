/**
 * An approver who cannot answer: they hand one request to a colleague, or
 * delegate their decisions while they are away (#1213).
 *
 * The unit, its people and the accepted swap are made through the API: the
 * organization, account and swap specs prove those steps.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Browser, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { adminPage, apiLogin, inboxRow, rowsOf } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

/** What a write through the API answers. */
async function send(page: Page, method: 'POST' | 'PUT' | 'PATCH', path: string, data: object): Promise<{ id: number }> {
  const response = await page.request.fetch(`/api/v1/${path}`, { method, data });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}

/** A unit with its manager, two colleagues and a requester, each in a page of their own. */
async function newUnit(browser: Browser) {
  const tag = Date.now().toString(36);
  const name = `E2E delegation ${tag}`;
  const admin = await adminPage(browser);
  const { id: orgUnitId } = await send(admin, 'POST', 'org/units', { name });
  const { id: departmentId } = await send(admin, 'POST', 'departments', { name, orgUnitId });

  const addPerson = async (role: string) => {
    const account = { email: `${role}-${tag}@example.invalid`, password: 'e2e-password-1' };
    const { id } = await send(admin, 'POST', 'users', {
      ...account,
      firstName: role,
      lastName: tag,
      departmentIds: [departmentId],
    });
    const page = await (await browser.newContext()).newPage();
    expect((await apiLogin(page.request, account)).status()).toBe(200);
    return { id, page, name: `${role} ${tag}` };
  };
  const approver = await addPerson('Approver');
  const deputy = await addPerson('Deputy');
  const requester = await addPerson('Requester');
  const colleague = await addPerson('Colleague');
  await send(admin, 'PUT', `org/units/${orgUnitId}`, { managerUserId: approver.id });
  const managerRole = (await rowsOf<{ id: number; name: string }>(admin, 'roles')).find((r) => r.name === 'Manager')!;
  await send(admin, 'POST', `roles/users/${approver.id}`, { roleId: managerRole.id });

  const close = async () => {
    for (const page of [admin, approver.page, deputy.page, requester.page, colleague.page]) await page.context().close();
  };
  return { name, admin, departmentId, approver, deputy, requester, colleague, close };
}

test('a colleague decides the request the approver handed to them', async ({ browser }) => {
  test.slow();
  const { name, admin, departmentId, approver, deputy, requester, colleague, close } = await newUnit(browser);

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

  const request = `${requester.name} gives ${days[0]}`;
  await (await inboxRow(approver.page, request)).getByRole('button', { expanded: false }).click();
  await approver.page.getByLabel('Delegate to team member').selectOption(deputy.name);
  await approver.page.getByRole('button', { name: 'Delegate', exact: true }).click();
  await expect(approver.page.getByText('No pending approvals for you.')).toBeVisible();

  await deputy.page.goto('/dashboard');
  await deputy.page.getByRole('button', { name: 'Notifications (1 unread)' }).click();
  await deputy.page.getByRole('menuitem').filter({ hasText: 'Approval requested' }).click();
  await deputy.page.getByRole('row').filter({ hasText: request }).getByRole('button', { name: /^Approve/ }).click();
  await deputy.page.getByRole('dialog').getByRole('button', { name: 'Confirm approve' }).click();
  await expect(deputy.page.getByText('No pending approvals for you.')).toBeVisible();

  await requester.page.goto('/my-shifts');
  await expect(
    requester.page.getByRole('cell', { name: new Date(days[1]).toLocaleDateString('en-US'), exact: true })
  ).toBeVisible();
  await close();
});

test('a deputy decides while the approver is away, until the delegation is revoked', async ({ browser }) => {
  test.slow();
  const { name, approver, deputy, requester, close } = await newUnit(browser);

  await approver.page.goto('/delegations');
  await approver.page.getByRole('button', { name: 'New Delegation' }).click();
  const dialog = approver.page.getByRole('dialog');
  await dialog.getByLabel('Delegate to').selectOption(deputy.name);
  await dialog.getByLabel('Expires At').fill(`${todayIso(7)}T12:00`);
  await dialog.getByLabel('Org unit').selectOption(name);
  // Acts on the whole organization, so it is not offered for one unit.
  await expect(dialog.getByRole('option', { name: 'Manage delegations' })).toHaveCount(0);
  await dialog.locator('#delegPermission').selectOption('Decide time off');
  await dialog.getByRole('button', { name: 'Submit delegation' }).click();
  const delegation = approver.page.getByRole('row').filter({ hasText: deputy.name });
  for (const text of ['Decide time off', name, 'Active']) await expect(delegation).toContainText(text);

  const askForTimeOff = async (day: string) => {
    await requester.page.goto('/time-off');
    const form = requester.page.getByRole('form', { name: 'Request' });
    await form.getByLabel('From', { exact: true }).fill(day);
    await form.getByLabel('To', { exact: true }).fill(day);
    await requester.page.getByRole('button', { name: 'Request', exact: true }).click();
    await expect(requester.page.getByRole('row').filter({ hasText: day })).toContainText('pending');
    return `${requester.name} asks for time off (vacation) from ${day} to ${day}`;
  };

  const whileAway = todayIso(20);
  const item = await inboxRow(deputy.page, await askForTimeOff(whileAway));
  await item.getByRole('button', { name: /^Approve/ }).click();
  await deputy.page.getByRole('dialog').getByRole('button', { name: 'Confirm approve' }).click();
  await expect(item).toHaveCount(0);
  await requester.page.reload();
  await expect(requester.page.getByRole('row').filter({ hasText: whileAway })).toContainText('approved');

  await delegation.getByRole('button', { name: /^Revoke/ }).click();
  await dialog.getByRole('button', { name: 'Confirm revoke' }).click();
  await expect(delegation).toContainText('Inactive');

  const afterReturn = await askForTimeOff(todayIso(25));
  await expect(await inboxRow(deputy.page, afterReturn)).toHaveCount(0);
  await expect(await inboxRow(approver.page, afterReturn)).toBeVisible();
  await close();
});
