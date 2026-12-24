/**
 * The swap journey, in the browsers of the three people it takes: Klara asks,
 * Luca answers, their manager decides (#771).
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { todayIso } from '../src/utils/format';
import { PEDIATRICS, adminPage, inboxRow, rowsOf, sessionPage } from './helpers';

const openSwaps = (page: Page) => page.goto('/shift-swaps');

/** The newest swap request the person can see. */
const newestRequest = (page: Page) => page.getByRole('table').locator('tbody tr').first();

const shiftOn = (day: string) => `${day} 08:00–16:00 — Pediatrics`;

/** The id of what `act` creates with a POST to `path`. */
async function createdId(page: Page, path: RegExp, act: () => Promise<void>): Promise<number> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && path.test(r.url())),
    act(),
  ]);
  expect(response.status()).toBe(201);
  return (await response.json()).data.id;
}

async function expectMyShifts(page: Page, { has, hasNot }: { has: string; hasNot: string }): Promise<void> {
  const dateCell = (day: string) =>
    page.getByRole('cell', { name: new Date(day).toLocaleDateString('en-US'), exact: true });
  await page.goto('/my-shifts');
  await expect(dateCell(has)).toBeVisible();
  await expect(dateCell(hasNot)).toHaveCount(0);
}

test.describe.serial('shift swaps', () => {
  let klara: Page;
  let luca: Page;
  let manager: Page;
  /** Four days: Klara works the first and the third, Luca the others. */
  let days: string[];

  test.beforeAll(async ({ browser }) => {
    klara = await sessionPage(browser, PEDIATRICS.klara.stateFile);
    luca = await sessionPage(browser, PEDIATRICS.luca.stateFile);
    manager = await sessionPage(browser, PEDIATRICS.manager.stateFile);

    // The browser projects and their retries share one database, and a
    // department has one schedule per day, so each run takes its own days,
    // after the seeded draft and within the 60 days candidates come from.
    const { project, retry } = test.info();
    const firstDay = 22 + (project.name === 'webkit' ? 8 : 0) + retry * 4;
    days = [0, 1, 2, 3].map((i) => todayIso(firstDay + i));

    const admin = await adminPage(browser);
    const post = async (path: string, data: object): Promise<number> => {
      const response = await admin.request.post(`/api/v1${path}`, { data });
      expect(response.status(), await response.text()).toBe(201);
      return Number((await response.json()).data.id);
    };
    const userId = async (page: Page): Promise<number> =>
      (await (await page.request.get('/api/v1/auth/verify')).json()).data.id;

    const departments = await rowsOf<{ id: number; name: string }>(admin, 'departments');
    const departmentId = departments.find((d) => d.name === 'Pediatrics')!.id;
    const scheduleId = await post('/schedules', {
      name: `E2E swaps ${days[0]}`,
      startDate: days[0],
      endDate: days[3],
      departmentId,
    });
    const people = [await userId(klara), await userId(luca)];
    for (const [i, date] of days.entries()) {
      const shiftId = await post('/shifts', {
        scheduleId,
        departmentId,
        date,
        startTime: '08:00',
        endTime: '16:00',
        minStaff: 1,
        maxStaff: 1,
      });
      await post('/assignments', { shiftId, userId: people[i % 2] });
    }
    const published = await admin.request.patch(`/api/v1/schedules/${scheduleId}/publish`, { data: {} });
    expect(published.status()).toBe(200);
    await admin.context().close();
  });

  test.afterAll(async () => {
    for (const page of [klara, luca, manager]) await page?.context().close();
  });

  /** Klara offers her first day for Luca's second one, from the list of candidates. */
  const propose = async (): Promise<number> => {
    await openSwaps(klara);
    await klara.getByLabel('The shift you would give up').selectOption({ label: shiftOn(days[0]) });
    const candidate = klara.getByRole('listitem').filter({ hasText: `You take ${days[1]}` });
    const id = await createdId(klara, /\/shift-swap$/, () =>
      candidate.getByRole('button', { name: 'Propose' }).click()
    );
    await expect(newestRequest(klara)).toContainText('Awaiting response');
    return id;
  };

  test('the other person declines, and the manager never sees it', async () => {
    const id = await propose();

    await openSwaps(luca);
    await newestRequest(luca).getByRole('button', { name: 'Decline' }).click();
    await expect(newestRequest(luca)).toContainText('Declined');

    await openSwaps(klara);
    await expect(newestRequest(klara)).toContainText('Declined by the other person');
    await expect(await inboxRow(manager, 'shift_swap_request', id)).toHaveCount(0);
  });

  test('the requester withdraws before the other person answers', async () => {
    await propose();
    await newestRequest(klara).getByRole('button', { name: 'Withdraw' }).click();
    await expect(newestRequest(klara)).toContainText('Cancelled');

    await openSwaps(luca);
    await expect(newestRequest(luca)).toContainText('Cancelled');
    await expect(newestRequest(luca).getByRole('button')).toHaveCount(0);
  });

  test('the manager decides only after the other person accepts, and the shifts change hands', async () => {
    const id = await propose();
    await expect(await inboxRow(manager, 'shift_swap_request', id)).toHaveCount(0);

    await openSwaps(luca);
    await expect(newestRequest(luca)).toContainText(`Klara DemoGives ${shiftOn(days[0])}`);
    await expect(newestRequest(luca)).toContainText(`YouGives ${shiftOn(days[1])}`);
    await newestRequest(luca).getByRole('button', { name: 'Accept' }).click();
    await expect(newestRequest(luca)).toContainText('Awaiting approval');

    await openSwaps(manager);
    const row = newestRequest(manager);
    await expect(row).toContainText(`Klara DemoGives ${shiftOn(days[0])}`);
    await expect(row).toContainText(`Luca DemoGives ${shiftOn(days[1])}`);
    await row.getByRole('button', { name: 'Approve — Klara Demo ↔ Luca Demo' }).click();
    await manager.getByRole('dialog').locator('#decisionNote').fill('Fine with me');
    await manager.getByRole('dialog').getByRole('button', { name: 'Confirm approve' }).click();
    await expect(row).toContainText('Approved');
    await expect(row.getByRole('button')).toHaveCount(0);

    await openSwaps(klara);
    await expect(newestRequest(klara)).toContainText('Approved');
    await expect(newestRequest(klara)).toContainText('Fine with me');
    await expectMyShifts(klara, { has: days[1], hasNot: days[0] });
    await expectMyShifts(luca, { has: days[0], hasNot: days[1] });
  });

  test('an offer on the open board is withdrawn, posted again and claimed', async () => {
    const offerOf = (page: Page) => page.getByRole('listitem').filter({ hasText: days[2] });
    const post = async () => {
      await klara.getByLabel('Post a shift to the board').selectOption({ label: shiftOn(days[2]) });
      await klara.getByRole('button', { name: 'Post', exact: true }).click();
    };

    await openSwaps(klara);
    await post();
    await offerOf(klara).getByRole('button', { name: 'Withdraw' }).click();
    await expect(offerOf(klara)).toHaveCount(0);
    await post();
    await expect(offerOf(klara)).toBeVisible();

    await openSwaps(luca);
    await offerOf(luca).getByRole('button', { name: 'Claim' }).click();
    await offerOf(luca).getByLabel('Offer one of your shifts back').selectOption({ label: shiftOn(days[3]) });
    const id = await createdId(luca, /\/shift-swap\/open\/\d+\/claim$/, () =>
      offerOf(luca).getByRole('button', { name: 'Confirm claim' }).click()
    );
    await expect(offerOf(luca)).toHaveCount(0);
    await expect(newestRequest(luca)).toContainText('Awaiting approval');

    // The claim is the other person's consent, so the manager is next.
    await expect(await inboxRow(manager, 'shift_swap_request', id)).toBeVisible();
  });
});
