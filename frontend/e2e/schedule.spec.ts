/**
 * Smoke: admin opens the Schedule page and creates a new schedule end-to-end.
 *
 * Verifies that the "New Schedule" button opens the modal, the form submits to
 * the backend, and the new schedule appears in the list.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { ADMIN_STATE_FILE } from './helpers';

// Signed in through the run's one shared login (see global-setup.ts): with
// two browser projects, per-spec logins exceed the backend's login limit.
test.use({ storageState: ADMIN_STATE_FILE });

test('admin can create a schedule via the UI', async ({ page }) => {
  await page.goto('/dashboard');

  await page.goto('/schedule');
  await page.getByTestId('open-create-schedule').click();

  const modal = page.getByRole('dialog', { name: /create schedule/i });
  await expect(modal).toBeVisible();

  const stamp = Date.now().toString(36);
  // Demo seed data often contains at least one schedule in the near-term date range.
  // Pick a window far enough in the future to avoid "overlapping schedule" conflicts.
  // Each browser project and each retry gets its own week: the projects
  // share one database, and the backend refuses a second schedule for the
  // same department and range (409), so the WebKit run, or a retry, collided
  // with the week the first run had just created.
  const { project, retry } = test.info();
  const runOffset = (project.name === 'webkit' ? 60 : 0) + retry * 14;
  const today = new Date();
  const start = new Date(today);
  start.setDate(today.getDate() + 60 + runOffset);
  const end = new Date(start);
  end.setDate(start.getDate() + 7);
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  await modal.getByLabel(/^name/i).fill(`E2E smoke ${stamp}`);
  await modal.getByLabel(/start date/i).fill(iso(start));
  await modal.getByLabel(/end date/i).fill(iso(end));

  const departmentSelect = modal.getByLabel(/^department/i);
  const optionValues = await departmentSelect.locator('option:not([disabled])').evaluateAll(
    (nodes) => nodes.map((n) => (n as HTMLOptionElement).value).filter(Boolean)
  );
  expect(optionValues.length).toBeGreaterThan(0);
  await departmentSelect.selectOption(optionValues[0]);

  const [createResponse] = await Promise.all([
    page
      .waitForResponse((res) => {
        const url = res.url();
        return res.request().method() === 'POST' && (url.includes('/api/schedules') || url.endsWith('/schedules'));
      })
      .catch(() => null),
    modal.getByRole('button', { name: /create schedule/i }).click(),
  ]);

  if (createResponse && !createResponse.ok()) {
    const body = await createResponse.text().catch(() => '<unreadable>');
    throw new Error(`Create schedule failed (${createResponse.status()}): ${body}`);
  }

  const errorAlert = modal.locator('[role="alert"].alert-danger');
  if (await errorAlert.isVisible().catch(() => false)) {
    const msg = (await errorAlert.textContent().catch(() => null))?.trim() ?? '<unknown>';
    throw new Error(`Create schedule modal error: ${msg}`);
  }

  await expect(modal).toBeHidden({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: new RegExp(`^E2E smoke ${stamp}$`) })).toBeVisible({
    timeout: 15_000,
  });
});

// The demo seed staffs the published schedules around today (#998). In the
// week grid only a person's name is a green badge.
test('the week grid names the people on a shift', async ({ page }) => {
  await page.goto('/schedule');
  await expect(page.getByRole('table').locator('.badge.bg-success').first()).toHaveText(/\S+ \S+/);
});
