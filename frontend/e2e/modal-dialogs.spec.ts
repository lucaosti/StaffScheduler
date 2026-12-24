/**
 * Every modal must accept pointer input (#941) and keep the keyboard focus (#1234).
 *
 * Eight dialogs rendered their `.modal-backdrop` inside `.modal`. Inside the
 * modal's stacking context the backdrop painted above the dialog, so every
 * click landed on it: nobody could approve or reject on Pending Approvals,
 * create or revoke a delegation, or create an approval workflow with a
 * mouse. Unit tests never saw it — jsdom has no layout, and
 * `fireEvent.click` dispatches straight to the element — so this has to be a
 * real browser clicking where a person would: fill a field, then press the
 * dialog's primary button and see the action complete.
 *
 * The steps form one serial chain because a type has one workflow, so it can
 * be created only after the delete confirm removed the seeded one.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { adminPage, managerPage } from './helpers';

const WORKFLOW_TYPE = 'Policy.Exception';
// The demo seed's manager account (emergency.manager@…) has user id 2.
const MANAGER_USER_ID = '2';

const dialog = (page: Page) => page.getByRole('dialog');

test.describe.serial('modal dialogs accept clicks', () => {
  let admin: Page;

  test.beforeAll(async ({ browser }) => {
    admin = await adminPage(browser);
  });

  test.afterAll(async () => {
    await admin.context().close();
  });

  test('delete confirm removes a workflow', async () => {
    await admin.goto('/admin/approval-workflows');

    await admin.getByRole('button', { name: `Delete workflow ${WORKFLOW_TYPE}` }).click();
    await dialog(admin).getByRole('button', { name: `Confirm delete workflow ${WORKFLOW_TYPE}` }).click();

    await expect(dialog(admin)).toBeHidden();
    await expect(admin.getByText(WORKFLOW_TYPE)).toBeHidden();
  });

  test('approval workflow modal creates a workflow', async () => {
    await admin.goto('/admin/approval-workflows');
    await admin.getByRole('button', { name: /new workflow/i }).click();
    await dialog(admin).locator('#wfChangeType').selectOption(WORKFLOW_TYPE);
    await dialog(admin).locator('#stepScope-0').selectOption('company_user');
    await dialog(admin).locator('#stepUserId-0').fill(MANAGER_USER_ID);
    await dialog(admin).getByRole('button', { name: 'Create workflow' }).click();
    await expect(dialog(admin)).toBeHidden();
    await expect(admin.getByText(WORKFLOW_TYPE)).toBeVisible();
  });

  test('decision modal approves a pending approval', async ({ browser }) => {
    // A loan into the manager's unit is theirs to decide. The seed makes the
    // admin the manager, and a member, of the lending unit.
    const units = (await (await admin.request.get('/api/v1/org/units')).json()).data as Array<{
      id: number;
      name: string;
      managerUserId: number;
    }>;
    const unit = (name: string) => units.find((u) => u.name === name)!;
    const filed = await admin.request.post('/api/v1/org/loans', {
      data: {
        userId: unit('Hospital').managerUserId,
        fromOrgUnitId: unit('Hospital').id,
        toOrgUnitId: unit('Emergency Department').id,
        startDate: '2099-01-01',
        endDate: '2099-01-02',
      },
    });
    expect(filed.status()).toBe(201);
    const { id: loanId } = (await filed.json()).data;

    const page = await managerPage(browser);
    await page.goto('/approvals/pending');

    const row = page.getByRole('row').filter({ hasText: `employee_loan #${loanId}` });
    await row.getByRole('button', { name: /^approve item/i }).click();
    await dialog(page).locator('#decisionNote').fill('Approved in e2e');
    await dialog(page).getByRole('button', { name: 'Confirm approve' }).click();

    await expect(dialog(page)).toBeHidden();
    await expect(row).toBeHidden();
    await page.context().close();
  });

  test('delegation modals create and revoke a delegation', async () => {
    await admin.goto('/delegations');

    await admin.getByRole('button', { name: /new delegation/i }).click();
    await dialog(admin).locator('#delegDelegateeId').fill(MANAGER_USER_ID);
    const expiry = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 16);
    await dialog(admin).locator('#delegExpiry').fill(expiry);
    await dialog(admin).locator('#delegPermissionInput').fill('schedule.read');
    await dialog(admin).getByRole('button', { name: /add permission/i }).click();
    await dialog(admin).getByRole('button', { name: 'Submit delegation' }).click();
    await expect(dialog(admin)).toBeHidden();

    await admin.getByRole('button', { name: /^revoke delegation/i }).first().click();
    await dialog(admin).locator('#revokeNote').fill('No longer needed');
    await dialog(admin).getByRole('button', { name: 'Confirm revoke' }).click();

    await expect(dialog(admin)).toBeHidden();
    await expect(admin.getByRole('button', { name: /^revoke delegation/i })).toHaveCount(0);
  });

  test('org chart details dialog closes from its own button', async () => {
    await admin.goto('/org-chart');

    // The unit node, not its expand/collapse toggle (also role="button").
    await admin.locator('g[role="button"][tabindex="0"]').first().click();
    await expect(dialog(admin)).toBeVisible();
    await dialog(admin).getByRole('button', { name: 'Close' }).click();

    await expect(dialog(admin)).toBeHidden();
  });
});

test('a dialog keeps the keyboard focus and gives it back', async ({ browser }) => {
  const page = await adminPage(browser);
  await page.goto('/employees');
  // Opened from the keyboard: WebKit does not focus a clicked button.
  const opener = page.getByRole('button', { name: 'Add Employee' });
  await opener.press('Enter');

  const form = page.getByRole('dialog', { name: 'Add New Employee' });
  await expect(form.getByLabel('Employee ID *')).toBeFocused();
  for (const key of ['Shift+Tab', 'Tab']) {
    for (let press = 0; press < 30; press++) {
      await page.keyboard.press(key);
      // The body holds the focus while it is on the browser's own controls.
      const outside = await form.evaluate(
        (el) => document.activeElement !== document.body && !el.contains(document.activeElement)
      );
      expect(outside, `${key} ${press + 1}`).toBe(false);
    }
  }

  await form.getByLabel('Employee ID *').press('Escape');
  await expect(form).toBeHidden();
  await expect(opener).toBeFocused();
  await page.context().close();
});
