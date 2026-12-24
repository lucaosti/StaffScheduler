/**
 * A person finds out who decides about them (#1331).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { PEDIATRICS, sessionPage } from './helpers';

test('the authority page names the manager of the unit and the decider of time off', async ({ browser }) => {
  const page = await sessionPage(browser, PEDIATRICS.klara.stateFile);
  await page.goto('/authority');

  await expect(page.getByRole('listitem').filter({ hasText: 'Pediatrics' })).toContainText('Paola Demo');
  await expect(page.getByRole('row').filter({ hasText: 'Time off' })).toContainText('Paola Demo');
  await page.context().close();
});
