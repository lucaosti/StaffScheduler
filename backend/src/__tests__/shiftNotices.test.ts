/**
 * Who is told about a change to published shifts, and what they are told.
 *
 * @author Luca Ostinelli
 */

import fs from 'fs';
import path from 'path';
import { noticeDeclined, noticeTaken, withShiftNotices } from '../services/shiftNotices';
import { driverDate } from './helpers/driverDate';

const row = (over: Record<string, unknown> = {}) => ({
  id: 10,
  user_id: 3,
  date: driverDate('2033-04-01'),
  start_time: '09:00:00',
  end_time: '17:00:00',
  ...over,
});

const ACTOR = 42;

/** Runs a change that turns `before` into `after`; returns the notices written, as [person, text]. */
const notices = async (before: unknown[], after: unknown[], shiftIds = [10]) => {
  const reads = [before, after];
  const statements: string[] = [];
  const written: unknown[][] = [];
  const conn = {
    execute: jest.fn(async (sql: string, params?: unknown[]) => {
      statements.push(sql);
      if (sql.includes('INSERT INTO notifications')) {
        written.push(params!);
        return [{ insertId: 1 }, null];
      }
      return [sql.includes('FROM shift_assignments') ? reads.shift() : [], null];
    }),
  };
  const result = await withShiftNotices({} as never, conn as never, shiftIds, ACTOR, async () => {
    statements.push('CHANGE');
    return 'done';
  });
  expect(result).toBe('done');
  return { statements, told: written.map(([userId, , , body]) => [userId, body]), written };
};

describe('withShiftNotices', () => {
  it('tells a person about a shift they gained, lost or had moved', async () => {
    const { told, written } = await notices(
      [row(), row({ user_id: 4 })],
      [row({ user_id: 4, start_time: '10:00:00' }), row({ user_id: 5 })]
    );
    expect(told).toEqual([
      [3, 'No longer assigned to you: 2033-04-01 09:00–17:00.'],
      [4, 'Moved: 2033-04-01 09:00–17:00 is now 2033-04-01 10:00–17:00.'],
      [5, 'Assigned to you: 2033-04-01 09:00–17:00.'],
    ]);
    expect(written[0]).toEqual([3, 'shift.changed', 'Your shifts have changed', told[0][1], '/my-shifts']);
  });

  it('sends one message per person, however many of their shifts changed', async () => {
    const { told } = await notices([row(), row({ id: 11, date: driverDate('2033-04-02') })], [], [10, 11]);
    expect(told).toEqual([
      [3, 'No longer assigned to you: 2033-04-01 09:00–17:00. No longer assigned to you: 2033-04-02 09:00–17:00.'],
    ]);
  });

  it('says nothing when nothing moved, or to the person who made the change', async () => {
    expect((await notices([row()], [row()])).told).toEqual([]);
    expect((await notices([], [row({ user_id: ACTOR })])).told).toEqual([]);
  });

  it('locks the shifts before reading who is on them', async () => {
    const { statements } = await notices([], []);
    expect(statements[0]).toContain('FOR UPDATE');
    expect(statements[2]).toBe('CHANGE');
  });

  it('just runs a change that touches no shift', async () => {
    const execute = jest.fn();
    await expect(withShiftNotices({} as never, { execute } as never, [], ACTOR, async () => 1)).resolves.toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('notices to the planner', () => {
  const assignment = {
    shiftId: 10,
    userName: 'Ada Lovelace',
    shiftDate: driverDate('2033-04-01'),
    startTime: '09:00:00',
    endTime: '17:00:00',
  };

  describe.each([
    ['assignment.declined', 'A shift was declined', noticeDeclined],
    ['assignment.taken', 'An open shift was taken', noticeTaken],
  ])('%s', (type, title, send) => {
    it.each([
      ['tells the planner, with a link to staff the shift', [{ planner_id: 9 }], 1],
      ['says nothing when the planner did it themselves', [{ planner_id: ACTOR }], 0],
      ['says nothing when nobody is known to plan it', [{ planner_id: null }], 0],
      ['says nothing about a shift that is not published', [], 0],
    ])('%s', async (_name, published, notified) => {
      const execute = jest.fn(async (sql: string, _params?: unknown[]) =>
        sql.includes('FROM shifts') ? [published, null] : [{ insertId: 1 }, null]
      );
      await send({} as never, { execute } as never, assignment as never, ACTOR);
      const written = execute.mock.calls.filter(([sql]) => sql.includes('INSERT INTO notifications'));
      expect(written).toHaveLength(notified);
      if (notified) {
        expect(written[0][1]).toEqual([9, type, title, 'Ada Lovelace, 2033-04-01 09:00–17:00.', '/shifts?staff=10']);
      }
    });
  });
});

describe('notification links (#1009)', () => {
  it('all point at a page of the app', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../../frontend/src/routes.ts'), 'utf8');
    const pages = [...routes.matchAll(/\bpath: '([^']+)'/g)].map((m) => m[1]);
    const services = path.join(__dirname, '../services');
    const links = fs
      .readdirSync(services)
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => [...fs.readFileSync(path.join(services, file), 'utf8').matchAll(/\blink: ['"`](\/[^'"`?]*)['"`?]/g)])
      .map((m) => m[1]);
    expect(links).toEqual(expect.arrayContaining(['/my-shifts', '/on-call']));
    expect(links.filter((link) => !pages.includes(link))).toEqual([]);
  });
});
