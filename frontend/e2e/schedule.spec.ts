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

// A department of its own keeps the period free in every project and retry.
test('a planner fills a week from a template and sees the shifts in the grid', async ({ page }) => {
  const name = `E2E template ${Date.now().toString(36)}`;
  const day = (offset: number) => {
    const date = new Date();
    date.setDate(date.getDate() - date.getDay() + offset);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  };
  const department = await page.request.post('/api/v1/departments', { data: { name } });
  expect(department.status()).toBe(201);
  const departmentId = (await department.json()).data.id;
  const template = await page.request.post('/api/v1/shifts/templates', {
    data: { name, departmentId, startTime: '07:00', endTime: '15:00', minStaff: 1, maxStaff: 2 },
  });
  expect(template.status()).toBe(201);

  await page.goto('/schedule');
  await page.getByTestId('open-create-schedule').click();
  const create = page.getByRole('dialog', { name: /create schedule/i });
  await create.getByLabel(/^name/i).fill(name);
  await create.getByLabel(/start date/i).fill(day(0));
  await create.getByLabel(/end date/i).fill(day(6));
  await create.getByLabel(/^department/i).selectOption({ label: name });
  await create.getByRole('button', { name: /create schedule/i }).click();
  await expect(create).toBeHidden();

  await page.locator('.card', { hasText: name }).getByRole('button', { name: /from template/i }).click();
  const fill = page.getByRole('dialog', { name: /from a template/i });
  await fill.getByLabel(/^template/i).selectOption({ label: `${name} (07:00 - 15:00)` });
  await fill.getByRole('button', { name: /create shifts/i }).click();
  await expect(page.getByText(/shifts created: 5\./i)).toBeVisible();

  await page.locator('select').selectOption({ label: name });
  const rows = page.getByRole('table').locator('tbody tr');
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toContainText(day(1));
  await expect(rows.first()).toContainText('07:00 - 15:00');
});
