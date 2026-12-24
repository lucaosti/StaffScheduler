/**
 * The calendar feed: its address is made in Settings, read by a client that
 * has no session, and stops working once revoked.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { employeePage } from './helpers';

test('a feed gives the shifts at their hours until it is revoked', async ({ browser, request }) => {
  const name = `Phone ${Date.now()}`;
  const page = await employeePage(browser);
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Calendar', exact: true }).click();
  await page.getByLabel('Name this subscription').fill(name);
  await page.getByRole('button', { name: 'Create feed URL' }).click();
  const address = await page.getByLabel('Calendar feed URL', { exact: true }).inputValue();

  const feed = await request.get(address);
  expect(feed.status()).toBe(200);
  expect(feed.headers()['content-type']).toContain('text/calendar');
  // The demo gives this person morning shifts, which start at 07:00.
  const hours = [...(await feed.text()).matchAll(/DTSTART:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/g)].map(
    ([, year, month, day, hour, minute, second]) =>
      new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`).getHours()
  );
  expect(hours).toContain(7);

  const unchanged = await request.get(address, { headers: { 'If-None-Match': feed.headers().etag } });
  expect(unchanged.status()).toBe(304);

  const row = page.getByRole('row', { name });
  await row.getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toContainText('Revoked');
  expect((await request.get(address)).status()).toBe(401);
});
