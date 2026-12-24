/**
 * The calendar feed: its address is made in Settings, read by a client that
 * has no session, and stops working once revoked.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { employeePage } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a feed gives the shifts of its owner until it is revoked', async ({ browser, request }) => {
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
  // The clock hours are in the zone of the server, which may not be this one: the
  // integration suite checks them, and here the shifts of the demo last eight hours.
  const moment = (name: string, event: string) => {
    const [, year, month, day, hour, minute] = event.match(new RegExp(`${name}:(\\d{4})(\\d\\d)(\\d\\d)T(\\d\\d)(\\d\\d)`))!;
    return Date.UTC(+year, +month - 1, +day, +hour, +minute);
  };
  const shifts = (await feed.text()).split('BEGIN:VEVENT').filter((event) => event.includes('UID:assignment-'));
  expect(shifts.map((shift) => (moment('DTEND', shift) - moment('DTSTART', shift)) / 3_600_000)).toContain(8);

  const unchanged = await request.get(address, { headers: { 'If-None-Match': feed.headers().etag } });
  expect(unchanged.status()).toBe(304);

  const row = page.getByRole('row', { name });
  await row.getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toContainText('Revoked');
  expect((await request.get(address)).status()).toBe(401);
});
