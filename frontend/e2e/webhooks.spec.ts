/**
 * An administrator adds a webhook in Settings, and its address receives a signed
 * request when a schedule is published (#886). The address is a server of this spec.
 *
 * @author Luca Ostinelli
 */

import { createHmac } from 'crypto';
import { expect, test } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { adminPage, rowsOf } from './helpers';
import { startOutsideServer } from './outsideServer';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('publishing a schedule reaches the address of a webhook, signed', async ({ browser }) => {
  test.slow();
  const name = `E2E webhook ${Date.now().toString(36)}`;
  const received: Array<{ body: string; signature: unknown; event: unknown }> = [];
  const receiver = await startOutsideServer(({ headers, body }, response) => {
    received.push({ body, signature: headers['x-webhook-signature'], event: headers['x-webhook-event'] });
    response.writeHead(202).end();
  });

  const admin = await adminPage(browser);
  const openWebhooks = async () => {
    await admin.goto('/settings');
    await admin.getByRole('button', { name: 'Webhooks' }).click();
  };
  await openWebhooks();
  await admin.getByRole('button', { name: 'Add webhook' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Add webhook' });
  await dialog.getByLabel('Address (URL)').fill(`${receiver.origin}/hook`);
  await dialog.getByLabel('Schedule published').check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  const secret = await admin.getByLabel(/^Signing secret/).inputValue();
  const webhook = admin.getByRole('row').filter({ hasText: receiver.origin });
  await expect(webhook).toContainText('Active');

  await test.step('the request arrives, signed with the secret shown', async () => {
    const send = async (method: 'post' | 'patch', path: string, data: object) => {
      const response = await admin.request[method](`/api/v1/${path}`, { data });
      expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
      return (await response.json()).data;
    };
    const [{ id: departmentId }] = await rowsOf<{ id: number }>(admin, 'departments');
    const date = todayIso(250);
    const schedule = await send('post', 'schedules', { name, startDate: date, endDate: date, departmentId });
    await send('post', 'shifts', {
      scheduleId: schedule.id, departmentId, date, startTime: '08:00', endTime: '12:00', minStaff: 1, maxStaff: 1,
    });
    await send('patch', `schedules/${schedule.id}/publish`, {});

    // The webhook hears of every schedule published meanwhile, not only of this one.
    const ofThisSchedule = () => received.filter(({ body }) => JSON.parse(body).scheduleId === schedule.id);
    await expect.poll(() => ofThisSchedule().length, { timeout: 45_000 }).toBe(1); // sent every 30 seconds
    const [{ body, signature, event }] = ofThisSchedule();
    expect(event).toBe('schedule.published');
    expect(JSON.parse(body).name).toBe(name);
    expect(signature).toBe(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  });

  await test.step('the delivery is listed with the answer', async () => {
    // The outcome is written just after the address has answered.
    await expect(async () => {
      await openWebhooks();
      await webhook.getByRole('button', { name: 'Deliveries' }).click();
      const delivery = admin.getByRole('region', { name: 'Deliveries' }).getByRole('row').filter({ hasText: 'Delivered' });
      await expect(delivery.first()).toContainText('202', { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  });

  await test.step('a deleted webhook leaves the list', async () => {
    await webhook.getByRole('button', { name: 'Delete' }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(webhook).toHaveCount(0);
  });

  await admin.context().close();
  receiver.stop();
});
