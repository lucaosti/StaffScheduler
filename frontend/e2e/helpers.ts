/**
 * Shared helpers for Playwright e2e smoke tests.
 *
 * @author Luca Ostinelli
 */

import os from 'os';
import path from 'path';
import type { Browser, Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

export const ADMIN = {
  email: process.env.E2E_ADMIN_EMAIL || 'admin@demo.staffscheduler.local',
  password: process.env.E2E_ADMIN_PASSWORD || 'demo1234',
};

export const MANAGER = {
  email: process.env.E2E_MANAGER_EMAIL || 'emergency.manager@demo.staffscheduler.local',
  password: process.env.E2E_MANAGER_PASSWORD || 'demo1234',
};

/** Where `global-setup.ts` saves a session (outside the repository). */
const stateFile = (name: string) => path.join(os.tmpdir(), `staff-scheduler-e2e-${name}.json`);

export const ADMIN_STATE_FILE = stateFile('admin');
export const MANAGER_STATE_FILE = stateFile('manager');

const demoAccount = (name: string) => ({
  email: `${name}@demo.staffscheduler.local`,
  password: 'demo1234',
  stateFile: stateFile(name),
});

/**
 * One unit's manager and two of its employees, for the request journeys. The
 * seed gives this unit no published schedule, so a spec finds only its own
 * shifts there.
 */
export const PEDIATRICS = {
  manager: demoAccount('pediatrics.manager'),
  klara: demoAccount('emp11'),
  luca: demoAccount('emp12'),
};

type PageOptions = { viewport?: { width: number; height: number } };

/** A page signed in through a session `global-setup.ts` saved. */
export async function sessionPage(browser: Browser, storageState: string, options: PageOptions = {}): Promise<Page> {
  const context = await browser.newContext({ storageState, ...options });
  const page = await context.newPage();
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/dashboard$/);
  return page;
}

/**
 * A page already signed in as ADMIN, from the one login `global-setup.ts`
 * performs per run — see there for why specs do not each log in.
 */
export async function adminPage(browser: Browser, options: PageOptions = {}): Promise<Page> {
  return sessionPage(browser, ADMIN_STATE_FILE, options);
}

/** A page already signed in as MANAGER, from the same once-per-run login. */
export async function managerPage(browser: Browser, options: PageOptions = {}): Promise<Page> {
  return sessionPage(browser, MANAGER_STATE_FILE, options);
}

/** The calendar day `offset` days from today, as "YYYY-MM-DD". */
export function dayFromNow(offset: number): string {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  return day.toISOString().slice(0, 10);
}

/** Opens the approvals inbox and returns the row of one request, which may be absent. */
export async function inboxRow(page: Page, entity: string, id: number): Promise<Locator> {
  await page.goto('/approvals/pending');
  // Loaded, so that an absent row means "not yours" and not "not yet".
  await expect(page.getByRole('table').or(page.getByText('No pending approvals for you.'))).toBeVisible();
  return page.getByRole('row').filter({ hasText: new RegExp(`${entity} #${id}\\b`) });
}

/**
 * Sign in via the real login form and wait for redirect to /dashboard.
 */
export async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);

  // Best-effort capture of the login response for diagnostics.
  // Do not hard-block the flow on this because some environments may not expose the response
  // (e.g. request is blocked preflight, service worker, or navigation interruption).
  const loginResponsePromise = page
    .waitForResponse(
      (res) => {
      const url = res.url();
      return url.includes('/api/auth/login') || url.endsWith('/auth/login');
      },
      { timeout: 30_000 }
    )
    .catch(() => null);

  await page.getByRole('button', { name: /sign in/i }).click();

  // Demo mode renders a persistent warning banner with role="alert". That must not be treated as
  // a login failure. We consider login successful only when the redirect to /dashboard happens.
  try {
    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 30_000 });
  } catch {
    const errorAlert = page.locator('[role="alert"].alert-danger').first();
    const errorText = (await errorAlert.textContent().catch(() => null))?.trim() ?? null;

    const loginResponse = await loginResponsePromise;
    if (loginResponse) {
      const body = await loginResponse.text().catch(() => '<unreadable>');
      throw new Error(
        `Login did not reach /dashboard. Error alert: ${errorText ?? '<none>'}. ` +
          `Login API: ${loginResponse.status()} ${loginResponse.url()} Body: ${body}`
      );
    }

    throw new Error(`Login did not reach /dashboard. Error alert: ${errorText ?? '<none>'}.`);
  }
}
