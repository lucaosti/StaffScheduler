/**
 * The time-off journey, in the browsers of an employee and of the manager who
 * decides (#770).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { PEDIATRICS, inboxRow, managerPage, sessionPage } from './helpers';

test.describe('time off', () => {
  let employee: Page;
  let manager: Page;

  test.beforeEach(async ({ browser }) => {
    employee = await sessionPage(browser, PEDIATRICS.klara.stateFile);
    manager = await sessionPage(browser, PEDIATRICS.manager.stateFile);
  });

  test.afterEach(async () => {
    await employee.context().close();
    await manager.context().close();
  });

  /**
   * Asks for three days off and returns the request's id and its row, found by
   * the dates entered. The browser projects and their retries share one
   * database, so each run asks for its own days, `week` telling its requests
   * apart.
   */
  const request = async (week: number) => {
    const { project, retry } = test.info();
    const firstDay = 70 + week * 7 + (project.name === 'webkit' ? 42 : 0) + retry * 21;
    const [from, to] = [todayIso(firstDay), todayIso(firstDay + 2)];

    await employee.goto('/time-off');
    const form = employee.getByRole('form', { name: 'Request' });
    await form.getByLabel('From', { exact: true }).fill(from);
    await form.getByLabel('To', { exact: true }).fill(to);
    const [response] = await Promise.all([
      employee.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/time-off')),
      employee.getByRole('button', { name: 'Request', exact: true }).click(),
    ]);
    expect(response.status()).toBe(201);

    const row = employee.getByRole('row').filter({ hasText: `${from} → ${to}` });
    await expect(row).toContainText('pending');
    return {
      id: (await response.json()).data.id as number,
      period: `${from} → ${to}`,
      description: `Klara Demo asks for time off (vacation) from ${from} to ${to}`,
      row,
    };
  };

  test('the manager of the unit approves, and the absence reaches the schedule', async ({ browser }) => {
    const { id, period, description, row } = await request(0);

    const otherManager = await managerPage(browser);
    await expect(await inboxRow(otherManager, description)).toHaveCount(0);
    await otherManager.context().close();

    const note = `Enjoy it (request ${id})`;
    await manager.goto('/time-off');
    await manager.getByRole('button', { name: `Approve — Klara Demo, ${period}` }).click();
    await manager.getByRole('dialog').locator('#decisionNote').fill(note);
    await manager.getByRole('dialog').getByRole('button', { name: 'Confirm approve' }).click();
    await expect(manager.getByRole('status').filter({ hasText: period })).toBeVisible();
    await expect(manager.getByRole('row').filter({ hasText: period })).toHaveCount(0);

    await employee.reload();
    await expect(row).toContainText('approved');
    await expect(row).toContainText(note);
    await expect(row).toContainText('Recorded');
  });

  test('a rejection reaches the employee with its note', async () => {
    const { id, description, row } = await request(1);
    const note = `Two colleagues are already away (request ${id})`;

    await manager.goto('/time-off');
    await manager.getByRole('button', { name: /^notifications/i }).click();
    await expect(manager.getByRole('menuitem').filter({ hasText: description })).toBeVisible();

    const item = await inboxRow(manager, description);
    await item.getByRole('button', { name: /^reject/i }).click();
    await manager.getByRole('dialog').locator('#decisionNote').fill(note);
    await manager.getByRole('dialog').getByRole('button', { name: 'Confirm reject' }).click();
    await expect(item).toHaveCount(0);

    await employee.reload();
    await expect(row).toContainText('rejected');
    await expect(row).toContainText(note);
    await employee.getByRole('button', { name: /^notifications/i }).click();
    await expect(employee.getByRole('menuitem').filter({ hasText: note })).toBeVisible();
  });

  test('the employee cancels a pending request', async () => {
    const { description, row } = await request(2);

    await row.getByRole('button', { name: 'Cancel' }).click();

    await expect(row).toContainText('cancelled');
    await expect(await inboxRow(manager, description)).toHaveCount(0);
  });
});
