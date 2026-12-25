/**
 * Unit tests for placing people on shifts (#987).
 *
 * Every writer that puts a person on a shift asks this one check. The property
 * that matters most is INDEPENDENCE: it reads the work people hold itself, so a
 * row the caller missed or never knew of still counts (#963). These cover each
 * reason to refuse, the order placements are judged in, and which rows the
 * reads leave out. That the locks hold under concurrency is proved on MySQL, in
 * integration/concurrency.integration.test.ts.
 *
 * @author Luca Ostinelli
 */

import { assertPlaceable, findUnplaceable, lockPersons } from '../services/placement';
import { WorkingTimeLimitsService, type WorkingTimeLimits } from '../services/WorkingTimeLimitsService';

jest.mock('../services/WorkingTimeLimitsService', () => ({
  ...jest.requireActual('../services/WorkingTimeLimitsService'),
  WorkingTimeLimitsService: jest.fn(),
}));

const LIMITS: WorkingTimeLimits = { maxHoursPerWeek: 40, maxConsecutiveDays: 5, minRestHoursBetweenShifts: 8 };

const resolve = jest.fn();
const limitsFor = (limits: Partial<WorkingTimeLimits> = {}) => {
  resolve.mockImplementation(async (ids: number[]) => ({
    limits: new Map(ids.map((id) => [id, { ...LIMITS, ...limits }])),
    contracts: new Map(),
  }));
};

beforeEach(() => {
  resolve.mockReset();
  limitsFor();
  (WorkingTimeLimitsService as unknown as jest.Mock).mockImplementation(() => ({ resolve }));
});

type Row = Record<string, unknown>;

const shift = (id: number, date: string, start_time: string, end_time: string, max_staff = 5): Row => ({
  id,
  date: date,
  start_time: `${start_time}:00`,
  end_time: `${end_time}:00`,
  max_staff,
});
const work = (user_id: number, date: string, start_time: string, end_time: string): Row => ({
  user_id,
  date: date,
  start_time,
  end_time,
});
const ANN = { id: 1, name: 'Ann Lee', absent: 0, unskilled: 0 };
const BOB = { id: 2, name: 'Bob Ray', absent: 0, unskilled: 0 };

/** Answers each of the check's reads by what identifies it; anything else throws. */
const dbWith = (rows: { shifts?: Row[]; people?: Row[]; seats?: Row[]; work?: Row[]; leave?: Row[] }) => {
  const answers: Array<[string, Row[]]> = [
    ['-- placement: the shifts', rows.shifts ?? []],
    ['-- placement: the seats taken', rows.seats ?? []],
    ['-- placement: the work people hold', rows.work ?? []],
    ['FROM time_off_requests', rows.leave ?? []],
    ['FROM users u', rows.people ?? [ANN, BOB]],
  ];
  const execute = jest.fn(async (sql: string, _params?: unknown[]) => {
    const hit = answers.find(([fragment]) => sql.includes(fragment));
    if (!hit) throw new Error(`no fixture matches this query:\n${sql}`);
    return [hit[1], null];
  });
  const callTo = (fragment: string) => execute.mock.calls.find(([sql]) => sql.includes(fragment))!;
  return { db: { execute } as never, execute, callTo };
};

const on = (shiftId: number, userId = 1) => ({ shiftId, userId });
const codes = (refusals: Array<{ shiftId: number; violations: Array<{ code: string }> }>) =>
  refusals.map((r) => [r.shiftId, r.violations.map((v) => v.code)]);

const MORNING = shift(10, '2026-05-01', '08:00', '16:00');

describe('lockPersons', () => {
  it('locks in id order, and names the people who are active', async () => {
    const execute = jest.fn().mockResolvedValue([[{ id: 7 }], null]);
    await expect(lockPersons({ execute } as never, [7, 8])).resolves.toEqual([7]);
    expect(execute.mock.calls[0][0]).toBe('SELECT id FROM users WHERE id IN (7,8) AND is_active = 1 ORDER BY id FOR UPDATE');
  });
});

describe('findUnplaceable', () => {
  it('reads nothing when nobody is placed', async () => {
    const { db, execute } = dbWith({});
    await expect(findUnplaceable(db, [])).resolves.toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('accepts people who fit, whatever they did beyond two weeks away', async () => {
    const { db } = dbWith({
      shifts: [MORNING, shift(11, '2026-05-20', '08:00', '16:00')],
      // Read for the later shift; outside the first one's window.
      work: [work(1, '2026-05-18', '08:00', '16:00')],
    });
    await expect(findUnplaceable(db, [on(10), on(10, 2), on(11)])).resolves.toEqual([]);
  });

  it.each<[string, Parameters<typeof dbWith>[0], string]>([
    ['NOT_ACTIVE', { people: [BOB] }, 'User 1 cannot take the shift on 2026-05-01 08:00-16:00: the account is not active'],
    [
      'ALREADY_ASSIGNED',
      { seats: [{ id: 5, shift_id: 10, user_id: 1, status: 'completed' }] },
      'Ann Lee cannot take the shift on 2026-05-01 08:00-16:00: there is already a completed assignment for them on it',
    ],
    [
      'ABSENT',
      { people: [{ ...ANN, absent: 1 }] },
      'Ann Lee cannot take the shift on 2026-05-01 08:00-16:00: they are absent at that time',
    ],
    [
      'MISSING_SKILL',
      { people: [{ ...ANN, unskilled: 1 }] },
      'Ann Lee cannot take the shift on 2026-05-01 08:00-16:00: they lack a required skill that day, or hold it at too low a level',
    ],
    [
      'SKILL_POLICY',
      { people: [{ ...ANN, barred: 1 }] },
      'Ann Lee cannot take the shift on 2026-05-01 08:00-16:00: a policy requires a skill they do not hold that day',
    ],
    [
      'OVERLAP',
      { work: [work(1, '2026-04-30', '22:00:00', '09:00:00')] },
      'Ann Lee cannot take the shift on 2026-05-01 08:00-16:00: it overlaps their shift on 2026-04-30 22:00-09:00',
    ],
  ])('refuses with %s, naming the person, the shift and the reason', async (code, rows, message) => {
    const { db } = dbWith({ shifts: [MORNING], ...rows });
    const refusals = await findUnplaceable(db, [on(10)]);
    expect(codes(refusals)).toEqual([[10, [code]]]);
    expect(refusals[0]).toMatchObject({ userId: 1, message });
  });

  it('names every reason, the working-time rules last', async () => {
    limitsFor({ maxHoursPerWeek: 8 });
    const { db } = dbWith({
      shifts: [shift(10, '2026-05-01', '08:00', '16:00', 1)],
      seats: [{ id: 5, shift_id: 10, user_id: 8, status: 'confirmed' }],
      people: [{ ...ANN, absent: 1, unskilled: 1, barred: 1 }],
      work: [work(1, '2026-05-01', '07:00', '09:00'), work(1, '2026-05-01', '15:00', '17:00')],
    });
    expect(codes(await findUnplaceable(db, [on(10)]))).toEqual([
      [10, ['SHIFT_FULL', 'ABSENT', 'MISSING_SKILL', 'OVERLAP', 'OVERLAP', 'SKILL_POLICY', 'MAX_WEEKLY_HOURS']],
    ]);
  });

  it('counts no break in the hours, of the shift or of the work already held', async () => {
    limitsFor({ maxHoursPerWeek: 15 });
    const breakOf = (break_minutes: number) => ({
      shifts: [{ ...MORNING, break_minutes }],
      work: [{ ...work(1, '2026-04-29', '08:00', '16:00'), break_minutes }],
    });
    expect(await findUnplaceable(dbWith(breakOf(30)).db, [on(10)])).toEqual([]);
    expect(codes(await findUnplaceable(dbWith(breakOf(0)).db, [on(10)]))).toEqual([[10, ['MAX_WEEKLY_HOURS']]]);
  });

  it('judges the average over all its weeks, with the leave taken in them', async () => {
    limitsFor({ averageHours: [{ hours: 8, weeks: 4 }] });
    // 24 h three weeks before: with this shift, the 32 h the four weeks allow.
    const history = ['2026-04-06', '2026-04-08', '2026-04-10'].map((date) => work(1, date, '08:00', '16:00'));
    const fits = dbWith({ shifts: [MORNING], work: history });
    await expect(findUnplaceable(fits.db, [on(10)])).resolves.toEqual([]);
    expect(fits.callTo('the work people hold')[0]).toContain('DATE_SUB(?, INTERVAL 27 DAY)');

    const { db } = dbWith({
      shifts: [MORNING],
      work: history,
      leave: [{ user_id: 1, start_date: '2026-04-13', end_date: '2026-04-19' }],
    });
    const [refusal] = await findUnplaceable(db, [on(10)]);
    expect(refusal.message).toContain('average of 10h a week over 4 weeks, exceeding the maximum of 8h');
    expect(refusal.violations).toEqual([
      expect.objectContaining({ code: 'MAX_AVERAGE_HOURS', details: { totalHours: 10, limit: 8, weeks: 4 } }),
    ]);
  });

  it('holds each person to their own average, and reads as far as the longest needs (#1340)', async () => {
    const averages = new Map([[2, [{ hours: 8, weeks: 4 }]]]);
    resolve.mockImplementation(async (ids: number[]) => ({
      limits: new Map(ids.map((id) => [id, { ...LIMITS, averageHours: averages.get(id) }])),
      contracts: new Map(),
    }));
    const history = ['2026-04-06', '2026-04-08', '2026-04-10', '2026-04-13'];
    const { db, callTo } = dbWith({
      shifts: [MORNING],
      work: [1, 2].flatMap((person) => history.map((date) => work(person, date, '08:00', '16:00'))),
    });
    expect(await findUnplaceable(db, [on(10), on(10, 2)])).toEqual([
      expect.objectContaining({ userId: 2, violations: [expect.objectContaining({ code: 'MAX_AVERAGE_HOURS' })] }),
    ]);
    expect(callTo('the work people hold')[0]).toContain('DATE_SUB(?, INTERVAL 27 DAY)');
  });

  it('refuses a shift that is gone, and still judges the others', async () => {
    const { db } = dbWith({ shifts: [MORNING] });
    const refusals = await findUnplaceable(db, [on(99), on(10)]);
    expect(refusals).toEqual([
      { ...on(99), message: 'Shift 99 no longer exists', violations: [expect.objectContaining({ code: 'SHIFT_GONE' })] },
    ]);
    const { db: empty, execute } = dbWith({});
    expect(codes(await findUnplaceable(empty, [on(99)]))).toEqual([[99, ['SHIFT_GONE']]]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('refuses a cancelled shift, whoever asks (#1289)', async () => {
    const { db } = dbWith({ shifts: [{ ...MORNING, status: 'cancelled' }] });
    expect(codes(await findUnplaceable(db, [on(10), on(10, 2)]))).toEqual([
      [10, ['SHIFT_CANCELLED']],
      [10, ['SHIFT_CANCELLED']],
    ]);
  });

  it('fills a shift up to its maximum, counting worked and open assignments and its own placements', async () => {
    const { db } = dbWith({
      shifts: [shift(10, '2026-05-01', '08:00', '16:00', 2)],
      seats: [
        { id: 5, shift_id: 10, user_id: 8, status: 'completed' },
        { id: 6, shift_id: 10, user_id: 9, status: 'cancelled' },
      ],
    });
    const refusals = await findUnplaceable(db, [on(10, 2), on(10, 1)]);
    expect(refusals.map((r) => [r.userId, r.violations[0].code])).toEqual([[2, 'SHIFT_FULL']]);
  });

  it('judges choices for one place apart from each other, with the same reads for any number', async () => {
    const { db, execute } = dbWith({ shifts: [shift(10, '2026-05-01', '08:00', '16:00', 1)] });
    await expect(findUnplaceable(db, [on(10, 1), on(10, 2)], { choices: true })).resolves.toEqual([]);
    expect(execute).toHaveBeenCalledTimes(4);
    expect(resolve).toHaveBeenCalledTimes(1);

    const { db: full } = dbWith({
      shifts: [shift(10, '2026-05-01', '08:00', '16:00', 1)],
      seats: [{ id: 5, shift_id: 10, user_id: 8, status: 'confirmed' }],
    });
    const refusals = await findUnplaceable(full, [on(10, 1), on(10, 2)], { choices: true });
    expect(refusals.map((r) => [r.userId, r.violations[0].code])).toEqual([[1, 'SHIFT_FULL'], [2, 'SHIFT_FULL']]);
  });

  it('judges choices of shifts for one person apart from each other', async () => {
    const { db } = dbWith({ shifts: [MORNING, { ...MORNING, id: 11 }] });
    await expect(findUnplaceable(db, [on(10), on(11)], { choices: true })).resolves.toEqual([]);
  });

  it('accepts a shift that fits once the person gives one of their own back, and no other', async () => {
    const fixture = {
      shifts: [MORNING, shift(11, '2026-05-02', '08:00', '16:00')],
      work: [
        { ...work(1, '2026-05-01', '10:00', '18:00'), id: 5 },
        { ...work(1, '2026-05-02', '07:00', '11:00'), id: 6 },
        { ...work(1, '2026-05-02', '12:00', '15:00'), id: 7 },
      ],
    };
    const refusedGiving = async (givesBack: number[]) =>
      codes(await findUnplaceable(dbWith(fixture).db, [on(10), on(11)], { choices: true, givesBack })).map(([id]) => id);
    expect(await refusedGiving([])).toEqual([10, 11]);
    expect(await refusedGiving([6])).toEqual([10, 11]);
    expect(await refusedGiving([5, 6, 7])).toEqual([11]);
  });

  it('takes no new seat for assignments it moves, and leaves them out of the work', async () => {
    const { db, callTo } = dbWith({
      shifts: [shift(10, '2026-05-01', '08:00', '16:00', 1)],
      seats: [{ id: 5, shift_id: 10, user_id: 2, status: 'confirmed' }, { id: 6, shift_id: 10, user_id: 1, status: 'pending' }],
    });
    await expect(findUnplaceable(db, [on(10)], { moving: [6] })).resolves.toEqual([]);
    expect(callTo('the work people hold')[0]).toContain('AND sa.id NOT IN (6)');
  });

  it('refuses the later of two shifts too close together, whatever order they are listed in', async () => {
    const { db } = dbWith({
      shifts: [shift(1, '2026-05-01', '23:00', '07:00'), shift(2, '2026-05-02', '07:00', '15:00')],
    });
    const refusals = await findUnplaceable(db, [on(2), on(1)]);
    expect(codes(refusals)).toEqual([[2, ['MIN_REST_HOURS']]]);
    expect(refusals[0].violations[0].message).toMatch(/^Only 0\.0h of rest/);
  });

  it('orders shifts of the same start by shift and person', async () => {
    const { db } = dbWith({ shifts: [MORNING, { ...MORNING, id: 11 }] });
    expect(codes(await findUnplaceable(db, [on(11), on(10)]))).toEqual([[11, ['OVERLAP']]]);
  });

  it('counts work already held and its own accepted placements toward the week', async () => {
    // 16 h a week: the day held plus one more fill it.
    limitsFor({ maxHoursPerWeek: 16 });
    const { db } = dbWith({
      shifts: [3, 5].map((d) => shift(d, `2026-05-0${d - 1}`, '09:00', '17:00')),
      work: [work(1, '2026-05-01', '09:00', '17:00')],
    });
    expect(codes(await findUnplaceable(db, [on(5), on(3)]))).toEqual([[5, ['MAX_WEEKLY_HOURS']]]);
  });

  it('refuses the consecutive day that breaks the cap', async () => {
    limitsFor({ maxConsecutiveDays: 2 });
    const { db } = dbWith({ shifts: [1, 2, 3].map((d) => shift(d, `2026-05-0${d}`, '09:00', '17:00')) });
    expect(codes(await findUnplaceable(db, [on(3), on(1), on(2)]))).toEqual([[3, ['MAX_CONSECUTIVE_DAYS']]]);
  });

  it("resolves each person's limits on the shift's own date", async () => {
    const { db } = dbWith({ shifts: [MORNING, shift(11, '2026-05-03', '08:00', '16:00')] });
    await findUnplaceable(db, [on(10), on(11), on(11, 2)]);
    expect(resolve.mock.calls).toEqual([
      [[1], '2026-05-01', '2026-05-01'],
      [[1, 2], '2026-05-03', '2026-05-03'],
    ]);
  });

  it('lets a cancelled person be assigned again, but not swapped onto the shift (#1169)', async () => {
    const { db } = dbWith({ shifts: [MORNING], seats: [{ id: 5, shift_id: 10, user_id: 1, status: 'cancelled' }] });
    await expect(findUnplaceable(db, [on(10)])).resolves.toEqual([]);
    expect(codes(await findUnplaceable(db, [on(10)], { moving: [6] }))).toEqual([[10, ['ALREADY_ASSIGNED']]]);
  });

  describe('for a change to people already placed', () => {
    /** What is refused when the shift moves from one time to another, all else staying the same. */
    const afterMove = async (from: Row, to: Row, rows: Parameters<typeof dbWith>[0]) => {
      const before = await findUnplaceable(dbWith({ ...rows, shifts: [from] }).db, [on(10)]);
      expect(before).toHaveLength(1);
      return codes(await findUnplaceable(dbWith({ ...rows, shifts: [to] }).db, [on(10)], { before }));
    };
    const at = (start: string, end: string) => shift(10, '2026-05-01', start, end);

    it.each<[string, string, string, Array<[number, string[]]>]>([
      ['more rest, though still too little', '07:00', '11:00', []],
      ['as much rest as before', '08:00', '12:00', []],
      ['less rest', '09:00', '13:00', [[10, ['MIN_REST_HOURS']]]],
      ['an overlap instead', '14:00', '18:00', [[10, ['OVERLAP']]]],
    ])('with too little rest after it: %s', async (_case, start, end, refused) => {
      const rows = { work: [work(1, '2026-05-01', '17:00', '21:00')] };
      expect(await afterMove(at('08:00', '12:00'), at(start, end), rows)).toEqual(refused);
    });

    it('refuses an overlap with another shift than the one it already overlapped', async () => {
      const rows = { work: [work(1, '2026-05-01', '07:00', '09:00'), work(1, '2026-05-01', '15:00', '17:00')] };
      expect(await afterMove(at('08:00', '10:00'), at('07:30', '09:30'), rows)).toEqual([]);
      expect(await afterMove(at('08:00', '10:00'), at('08:30', '15:30'), rows)).toEqual([[10, ['OVERLAP']]]);
    });

    it('does not hold an absence against the edit, but still names what is new', async () => {
      const rows = { people: [{ ...ANN, absent: 1 }] };
      expect(await afterMove(MORNING, at('09:00', '17:00'), rows)).toEqual([]);
      limitsFor({ maxHoursPerWeek: 8 });
      expect(await afterMove(MORNING, at('08:00', '17:00'), rows)).toEqual([[10, ['MAX_WEEKLY_HOURS']]]);
    });
  });

  describe('for the plan of a schedule', () => {
    const seats = ['pending', 'completed', 'cancelled'].map((status, i) => ({ id: i, shift_id: 10, user_id: i + 1, status }));
    const CAT = { id: 3, name: 'Cat Fox', absent: 0, unskilled: 0 };
    const people = [ANN, BOB, CAT];
    const placements = people.map(({ id }) => on(10, id));

    it('leaves out the work and the seats the plan replaces', async () => {
      const { db, callTo } = dbWith({ shifts: [MORNING], people, seats });
      await expect(findUnplaceable(db, placements, { plan: { scheduleId: 9, replaces: true } })).resolves.toEqual([]);
      const [sql, params] = callTo('the work people hold');
      expect(params).toEqual([9, '2026-05-01', '2026-05-01', 9]);
      // Another draft of the same department is an alternative, not work.
      expect(sql).toMatch(/AND NOT \(plan\.id IS NOT NULL\s+AND sc\.department_id = plan\.department_id/);
    });

    it('keeps a worked shift: it fills its seat, and its own row does not refuse it (#1062)', async () => {
      const { db } = dbWith({
        shifts: [shift(10, '2026-05-01', '08:00', '16:00', 1)],
        people,
        seats: [{ id: 5, shift_id: 10, user_id: 2, status: 'completed' }],
        work: [work(2, '2026-05-01', '08:00', '16:00')],
      });
      expect(codes(await findUnplaceable(db, [on(10), on(10, 2)], { plan: { scheduleId: 9, replaces: true } }))).toEqual([
        [10, ['SHIFT_FULL']],
      ]);
    });

    it('counts what the schedule holds when the plan only adds to it', async () => {
      const { db, callTo } = dbWith({ shifts: [MORNING], people, seats });
      expect(await findUnplaceable(db, placements, { plan: { scheduleId: 9, replaces: false } })).toHaveLength(2);
      expect(callTo('the work people hold')[1]).toEqual([9, '2026-05-01', '2026-05-01', 0]);
    });
  });
});

describe('assertPlaceable', () => {
  it('passes when everyone fits', async () => {
    const { db } = dbWith({ shifts: [MORNING] });
    await expect(assertPlaceable(db, [on(10)])).resolves.toBeUndefined();
  });

  it('refuses the change with 409 and the violations otherwise', async () => {
    const { db } = dbWith({ shifts: [MORNING], people: [{ ...ANN, absent: 1 }, BOB] });
    await expect(assertPlaceable(db, [on(10, 2), on(10)])).rejects.toMatchObject({
      status: 409,
      code: 'PLACEMENT_REFUSED',
      userId: 1,
      message: expect.stringContaining('Ann Lee cannot take the shift'),
      details: [{ code: 'ABSENT', message: 'they are absent at that time' }],
    });
  });
});
