/**
 * Every menu entry opens its page, and no page asks for data its user may not
 * read (#893). ADMIN holds every permission, so only the other roles can fail.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { employeePage, managerPage } from './helpers';

for (const [role, openPage] of [
  ['manager', managerPage],
  ['employee', employeePage],
] as const) {
  test(`every menu entry of the ${role} opens without a refused request`, async ({ browser }) => {
    const page = await openPage(browser);
    const refused: string[] = [];
    let lastRequest = Date.now();
    page.on('request', () => {
      lastRequest = Date.now();
    });
    page.on('response', (response) => {
      lastRequest = Date.now();
      if (response.status() === 403) refused.push(`${response.request().method()} ${response.url()}`);
    });

    const menu = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(menu.getByRole('link').first()).toBeVisible();
    const paths = await menu.getByRole('link').evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    for (const path of paths) {
      await menu.locator(`a[href="${path}"]`).click();
      await expect.poll(() => Date.now() - lastRequest, { message: `${path} settles` }).toBeGreaterThan(500);
      expect(new URL(page.url()).pathname).toBe(path);
    }

    expect(refused).toEqual([]);
  });
}
