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
 * The demo data holds a request of every type, so the workflow deleted here has
 * open requests. Its steps are put back at the end, for policies.spec.ts.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { adminPage, inboxRow, managerPage } from './helpers';

const WORKFLOW_TYPE = 'Policy exception';
// The demo seed's manager account (emergency.manager@…).
const MANAGER_NAME = 'Mara Demo';

const dialog = (page: Page) => page.getByRole('dialog');

test.describe.serial('modal dialogs accept clicks', () => {
  const workflows = '/api/v1/approval-workflows';
  let admin: Page;
  let seeded: { steps: object[] };

  const workflow = async () => (await (await admin.request.get(`${workflows}/Policy.Exception`)).json()).data;

  test.beforeAll(async ({ browser }) => {
    admin = await adminPage(browser);
    seeded = await workflow();
  });

  // The specs of the next browser share the database and file exceptions: they need the seeded approver.
  test.afterAll(async () => {
    const left = await workflow();
    const restored = left
      ? await admin.request.put(`${workflows}/${left.id}`, { data: { steps: seeded.steps } })
      : await admin.request.post(workflows, { data: { changeType: 'Policy.Exception', steps: seeded.steps } });
    expect(restored.ok()).toBe(true);
    await admin.context().close();
  });

  const fillWorkflow = async () => {
    await admin.getByRole('button', { name: /new workflow/i }).click();
    await dialog(admin).locator('#wfChangeType').selectOption({ label: WORKFLOW_TYPE });
    await dialog(admin).locator('#stepScope-0').selectOption('company_user');
    await dialog(admin).locator('#stepUserId-0').selectOption({ label: MANAGER_NAME });
    await dialog(admin).getByRole('button', { name: 'Create workflow' }).click();
  };

  test('approval workflow modal shows the refusal of a second workflow of a type', async () => {
    await admin.goto('/admin/approval-workflows');
    await fillWorkflow();
    await expect(dialog(admin).getByRole('alert')).toContainText('already exists');
    await dialog(admin).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(admin)).toBeHidden();
  });

  test('delete confirm removes a workflow with open requests, and a new one takes its place', async () => {
    const listed = admin.getByText(WORKFLOW_TYPE, { exact: true });
    await admin.getByRole('button', { name: `Delete workflow ${WORKFLOW_TYPE}` }).click();
    await dialog(admin).getByRole('button', { name: `Confirm delete workflow ${WORKFLOW_TYPE}` }).click();
    await expect(dialog(admin)).toBeHidden();
    await expect(listed).toBeHidden();

    await fillWorkflow();
    await expect(dialog(admin)).toBeHidden();
    await expect(listed).toBeVisible();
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

    const page = await managerPage(browser);
    const row = await inboxRow(page, 'Hospital lends Ada Demo to Emergency Department from 2099-01-01 to 2099-01-02');
    await row.getByRole('button', { name: /^approve/i }).click();
    await dialog(page).locator('#decisionNote').fill('Approved in e2e');
    await dialog(page).getByRole('button', { name: 'Confirm approve' }).click();

    await expect(dialog(page)).toBeHidden();
    await expect(row).toBeHidden();
    await page.context().close();
  });

  test('delegation modals create and revoke a delegation', async () => {
    await admin.goto('/delegations');

    await admin.getByRole('button', { name: /new delegation/i }).click();
    await dialog(admin).locator('#delegDelegatee').selectOption({ label: MANAGER_NAME });
    const expiry = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 16);
    await dialog(admin).locator('#delegExpiry').fill(expiry);
    await dialog(admin).locator('#delegPermission').selectOption('schedule.read');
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
