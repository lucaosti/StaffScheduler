/**
 * On call from end to end (#1032): a manager creates a period and puts a person
 * on it, changes its hours, and the person is told and finds it on their own page.
 *
 * @author Luca Ostinelli
 */

import { expect, test, type Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { employeePage, managerPage } from './helpers';

const openDay = async (page: Page, date: string) => {
  await page.goto('/on-call');
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
};

test('a manager puts a person on call and the person sees it', async ({ browser }) => {
  // One day per browser project and per retry: they share a database.
  const { project, retry } = test.info();
  const date = todayIso(500 + (project.name === 'webkit' ? 60 : 0) + retry);

  const manager = await managerPage(browser);
  await openDay(manager, date);
  await manager.getByRole('button', { name: 'New period' }).click();
  const form = manager.getByRole('dialog', { name: 'New period' });
  await form.getByLabel('Department').selectOption({ label: 'Emergency' });
  await form.getByLabel('Date').fill(date);
  await form.getByLabel('Start').fill('20:00');
  await form.getByLabel('End').fill('08:00');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();

  const period = manager.getByRole('row').filter({ hasText: date });
  await expect(period).toContainText('0/1');
  await period.getByRole('button', { name: 'Who' }).click();
  await manager.getByLabel('Person', { exact: true }).selectOption({ label: 'Anna Demo' });
  await manager.getByRole('button', { name: 'Add to rota' }).click();
  await expect(manager.getByRole('listitem').filter({ hasText: 'Anna Demo' })).toBeVisible();
  await expect(period).toContainText('1/1');
  await expect(period).toContainText('assigned');

  await period.getByRole('button', { name: 'Edit' }).click();
  const edit = manager.getByRole('dialog', { name: 'Edit on-call period' });
  await edit.getByLabel('End').fill('09:00');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect(period).toContainText('20:00–09:00');

  const employee = await employeePage(browser);
  await employee.getByRole('button', { name: /^Notifications/ }).click();
  await employee.getByRole('menuitem').filter({ hasText: `Assigned to you: on call ${date} 20:00–08:00.` }).click();
  await expect(employee).toHaveURL(/\/on-call$/);
  await openDay(employee, date);
  await expect(employee.getByRole('listitem').filter({ hasText: date })).toHaveText(`${date} 20:00–09:00 — Emergency`);
});
