/**
 * A person declines a published shift: whoever planned it is told, the schedule
 * shows the shift as short, and someone else gets it (#1207).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { addEmployee, adminPage, login } from './helpers';
import { addDepartment, assign, chooseDepartment, draftShift, notice, openShift, publish } from './planning';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a declined shift comes back to the planner, who gives it to someone else', async ({ browser, page }) => {
  test.slow();
  const id = Date.now().toString(36);
  const department = `E2E decline ${id}`;
  const [declines, takesOver] = [`Declines-${id}`, `Takes-over-${id}`];
  const daysAhead = 10;
  const date = todayIso(daysAhead);

  const planner = await adminPage(browser);
  await addDepartment(planner, department);
  const account = await addEmployee(planner, declines, department);
  await addEmployee(planner, takesOver, department);
  await draftShift(planner, department, daysAhead);
  await assign(await openShift(planner, department, 'Staff'), declines);
  await publish(planner, department);
  const card = planner.locator('.card', { has: planner.getByRole('heading', { name: department, exact: true }) });
  const short = card.getByText('Shifts that still need people: 1');

  await login(page, account.email, account.password);
  await page.goto('/my-shifts');
  const shift = page.getByRole('row').filter({ hasText: department });
  await shift.getByRole('button', { name: 'Decline' }).click();
  await expect(shift).toContainText('cancelled');

  await (await notice(planner, `E2E ${declines}, ${date} 08:30–16:30.`)).click();
  const panel = planner.getByRole('dialog');
  await expect(panel.getByRole('listitem').filter({ hasText: declines })).toContainText('cancelled');

  await planner.goto('/schedule');
  await chooseDepartment(planner, department);
  await expect(short).toBeVisible();
  await card.getByRole('link', { name: `${date} 08:30–16:30 (0/1)` }).click();
  await assign(panel, takesOver);
  await panel.getByRole('button', { name: 'Close' }).click();

  // Back without a reload: the page still holds the old list and has to drop it.
  await planner.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Schedule', exact: true }).click();
  await chooseDepartment(planner, department);
  await expect(card).toBeVisible();
  await expect(short).toHaveCount(0);
  await planner.context().close();
});
