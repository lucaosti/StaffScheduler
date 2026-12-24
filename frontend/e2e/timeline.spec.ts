/**
 * The timeline shows who works when, on every schedule together (#1331).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { ADMIN_STATE_FILE, addEmployee } from './helpers';
import { addDepartment, assign, draftShift, openShift } from './planning';

test.use({ storageState: ADMIN_STATE_FILE });
test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('an assigned shift is a bar on the line of its person, inside its period only', async ({ page }) => {
  const id = Date.now().toString(36);
  const department = `E2E timeline ${id}`;
  await addDepartment(page, department);
  await addEmployee(page, `Line-${id}`, department);
  await draftShift(page, department, 2);
  await assign(await openShift(page, department, 'Staff'), `Line-${id}`);

  await page.goto('/timeline');
  const line = page.getByRole('row').filter({ hasText: `E2E Line-${id}` });
  await expect(line.getByTitle(department)).toBeVisible();

  await page.getByLabel('Source').selectOption('On call');
  await expect(line).toHaveCount(0);
  await page.getByLabel('Source').selectOption('Shifts');
  await expect(line).toBeVisible();

  await page.getByLabel('From', { exact: true }).fill(todayIso(3));
  await expect(line).toHaveCount(0);
});
