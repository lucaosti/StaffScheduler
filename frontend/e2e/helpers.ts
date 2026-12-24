/**
 * Shared helpers for Playwright e2e smoke tests.
 *
 * @author Luca Ostinelli
 */

import { randomInt } from 'crypto';
import os from 'os';
import path from 'path';
import type { APIRequestContext, APIResponse, Browser, Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

export const ADMIN = {
  email: process.env.E2E_ADMIN_EMAIL || 'admin@demo.staffscheduler.local',
  password: process.env.E2E_ADMIN_PASSWORD || 'demo1234',
};

export const MANAGER = {
  email: process.env.E2E_MANAGER_EMAIL || 'emergency.manager@demo.staffscheduler.local',
  password: process.env.E2E_MANAGER_PASSWORD || 'demo1234',
};

export const EMPLOYEE = {
  email: process.env.E2E_EMPLOYEE_EMAIL || 'emp01@demo.staffscheduler.local',
  password: process.env.E2E_EMPLOYEE_PASSWORD || 'demo1234',
};

/** Where `global-setup.ts` saves a session (outside the repository). */
const stateFile = (name: string) => path.join(os.tmpdir(), `staff-scheduler-e2e-${name}.json`);

export const ADMIN_STATE_FILE = stateFile('admin');
export const MANAGER_STATE_FILE = stateFile('manager');
export const EMPLOYEE_STATE_FILE = stateFile('employee');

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

/** A page already signed in as EMPLOYEE, from the same once-per-run login. */
export async function employeePage(browser: Browser, options: PageOptions = {}): Promise<Page> {
  return sessionPage(browser, EMPLOYEE_STATE_FILE, options);
}

/** Opens the approvals inbox and returns the row of the request described so, which may be absent. */
export async function inboxRow(page: Page, description: string): Promise<Locator> {
  await page.goto('/approvals/pending');
  // Loaded, so that an absent row means "not yours" and not "not yet".
  await expect(page.getByRole('table').or(page.getByText('No pending approvals for you.'))).toBeVisible();
  return page.getByRole('row').filter({ hasText: description });
}

type Account = { email: string; password: string };

/**
 * The backend allows ten logins per address in 15 minutes; it trusts one proxy
 * here, so a random forwarded address gives each login a limit of its own.
 */
const ownAddress = () => ({ 'X-Forwarded-For': `10.0.${randomInt(256)}.${randomInt(256)}` });

/** Gives the logins of the page's form an address of their own, as `apiLogin` has. */
export async function loginFromOwnAddress(page: Page): Promise<void> {
  await page.route('**/auth/login', (route) =>
    route.continue({ headers: { ...route.request().headers(), ...ownAddress() } })
  );
}

/** Signs in without the form. */
export async function apiLogin(request: APIRequestContext, data: Account & { code?: string }): Promise<APIResponse> {
  return request.post('/api/v1/auth/login', { data, headers: ownAddress() });
}

/** The rows of an API list, as the signed-in page may see them. */
export async function rowsOf<T>(page: Page, path: string): Promise<T[]> {
  const response = await page.request.get(`/api/v1/${path}`);
  expect(response.status(), path).toBe(200);
  return (await response.json()).data;
}

/**
 * A new account holding `role`, for one org unit when named, and a page signed
 * in as them: for specs that change the account or need a scope no demo account has.
 */
export async function newAccountPage(
  browser: Browser,
  role: 'Manager' | 'Employee',
  unitName?: string
): Promise<{ page: Page; account: Account }> {
  const admin = await adminPage(browser);
  const idOf = async (path: string, name: string) =>
    (await rowsOf<{ id: number; name: string }>(admin, path)).find((row) => row.name === name)!.id;
  const account = { email: `e2e-${Date.now()}@example.invalid`, password: 'e2e-password-1' };
  const orgUnitId = await idOf('org/units', unitName ?? 'Surgery');
  const created = await admin.request.post('/api/v1/users', {
    // No default role: it is organization-wide, and would widen a role held for one unit.
    data: { ...account, firstName: 'New', lastName: role, orgUnitId, roleIds: [] },
  });
  expect(created.status()).toBe(201);
  const granted = await admin.request.post(`/api/v1/roles/users/${(await created.json()).data.id}`, {
    data: {
      roleId: await idOf('roles', role),
      scopeOrgUnitId: unitName ? orgUnitId : null,
    },
  });
  expect(granted.status()).toBe(201);
  await admin.context().close();

  const page = await (await browser.newContext()).newPage();
  expect((await apiLogin(page.request, account)).status()).toBe(200);
  await page.goto('/dashboard');
  return { page, account };
}

/** Adds "E2E <lastName>" on the Employees page, which then lists only them, with a password to sign in with. */
export async function addEmployee(admin: Page, lastName: string, department: string): Promise<Account> {
  const account = { email: `e2e-${Date.now()}@example.invalid`, password: 'e2e-password-1' };
  await admin.goto('/employees');
  await admin.getByRole('button', { name: 'Add Employee' }).click();
  await admin.getByLabel('Employee ID *').fill(account.email);
  await admin.getByLabel('Email *').fill(account.email);
  await admin.getByLabel('Set an initial password').check();
  await admin.getByLabel('Initial password', { exact: true }).fill(account.password);
  await admin.getByLabel('First Name *').fill('E2E');
  await admin.getByLabel('Last Name *').fill(lastName);
  await admin.getByLabel('Department', { exact: true }).selectOption({ label: department });
  await admin.getByRole('button', { name: 'Create Employee' }).click();
  await expect(admin.getByRole('row', { name: account.email })).toBeVisible();
  return account;
}

/**
 * Sign in via the real login form and wait for redirect to /dashboard.
 */
export async function login(page: Page, email: string, password: string): Promise<void> {
  await loginFromOwnAddress(page);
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
