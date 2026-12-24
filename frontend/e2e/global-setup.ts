/**
 * Signs each demo account in once per run and saves the session for its page
 * helper (`adminPage`, `managerPage`, `employeePage`).
 *
 * One login here serves every spec that is not about logging in.
 *
 * @author Luca Ostinelli
 */

import { expect, request, type FullConfig } from '@playwright/test';
import {
  ADMIN, ADMIN_STATE_FILE, EMPLOYEE, EMPLOYEE_STATE_FILE, MANAGER, MANAGER_STATE_FILE, apiLogin,
} from './helpers';

export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = config.projects[0].use.baseURL;
  // One context per account: they are separate sessions, and a shared
  // context would let the second login replace the first one's cookies.
  for (const [account, path] of [
    [ADMIN, ADMIN_STATE_FILE],
    [MANAGER, MANAGER_STATE_FILE],
    [EMPLOYEE, EMPLOYEE_STATE_FILE],
  ] as const) {
    const context = await request.newContext({ baseURL });
    expect((await apiLogin(context, account)).status(), account.email).toBe(200);
    await context.storageState({ path });
    await context.dispose();
  }
}
