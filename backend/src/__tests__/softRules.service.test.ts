/**
 * Which soft rules a schedule breaks, and for whom (#1039). The checks have
 * their own tests in optimizer.parity.test.ts; these cover what is reported.
 *
 * @author Luca Ostinelli
 */

import { AutoScheduleInputLoader } from '../services/AutoScheduleInputLoader';
import { findSoftRuleBreaches, SoftRuleService } from '../services/SoftRuleService';
import type { ScheduleInputs } from '../services/autoScheduleProblem';

const day = (n: number): string => `2026-05-${String(n).padStart(2, '0')}`;
const shift = (id: number, date: string, start_time = '08:00:00', end_time = '16:00:00') => ({
  id,
  date,
  start_time,
  end_time,
  min_staff: 1,
  max_staff: 2,
});
const held = (userId: number, ...shiftIds: number[]) =>
  shiftIds.map((id) => ({ employee_id: String(userId), shift_id: String(id) }));

/** Two weeks from Friday 1 May 2026, one shift a day, and a contract asking for 2 days off a week, in a row. */
const FORTNIGHT = Array.from({ length: 14 }, (_, i) => shift(i + 1, day(i + 1)));
const CONTRACT = {
  from: '2026-01-01',
  to: '2026-12-31',
  maxHoursPerWeek: null,
  minHoursPerWeek: null,
  maxHoursPerDay: null,
  maxConsecutiveDays: null,
  minHoursBetweenShifts: null,
  minConsecutiveDaysOff: 2,
  minDaysOffPerPeriod: 2,
};

const inputs = (over: Partial<ScheduleInputs>): ScheduleInputs => ({
  schedule: { id: 1, department_id: 3, start_date: day(1), end_date: day(14), status: 'draft' },
  shifts: FORTNIGHT,
  employees: [1, 2].map((id) => ({ id, min_hours_per_week: 0 })),
  pinned: [],
  held: [],
  pairings: [],
  contracts: new Map(),
  workingTimeLimits: new Map(
    [1, 2].map((id) => [id, { maxHoursPerWeek: 40, maxConsecutiveDays: 5, minRestHoursBetweenShifts: 8 }])
  ),
  unavailableByUser: new Map(),
  barredShiftsByUser: new Map(),
  unavailableShiftsByUser: new Map(),
  externalAssignmentsByUser: new Map(),
  carried: new Map(),
  rotationHistory: new Map(),
  ...over,
});

describe('findSoftRuleBreaches', () => {
  it.each(['draft', 'published'])('reports the days off a contract asks for on a %s schedule, a week once', (status) => {
    const everyDay = held(1, ...FORTNIGHT.map((s) => s.id));
    const { schedule } = inputs({});
    expect(
      findSoftRuleBreaches(inputs({ schedule: { ...schedule, status }, held: everyDay, contracts: new Map([[1, [CONTRACT]]]) }))
    ).toEqual([
      { rule: 'consecutiveDaysOff', userId: 1, date: day(1), required: 2, actual: 0 },
      { rule: 'consecutiveDaysOff', userId: 1, date: day(8), required: 2, actual: 0 },
      { rule: 'daysOff', userId: 1, date: null, required: 4, actual: 0 },
    ]);
  });

  // Monday 4 to Sunday 10 May, on a ward open Monday to Friday (#1266).
  it.each<[string, Array<{ date: string; start_time: string; end_time: string }>, unknown[]]>([
    ['counts the weekend a ward is closed as days off', [], []],
    [
      'does not count it when the person works elsewhere then',
      [{ date: day(9), start_time: '08:00:00', end_time: '16:00:00' }],
      [
        { rule: 'consecutiveDaysOff', userId: 1, date: day(4), required: 2, actual: 1 },
        { rule: 'daysOff', userId: 1, date: null, required: 2, actual: 1 },
      ],
    ],
  ])('%s', (_case, elsewhere, breaches) => {
    const shifts = [4, 5, 6, 7, 8].map((n) => shift(n, day(n)));
    expect(
      findSoftRuleBreaches(
        inputs({
          schedule: { ...inputs({}).schedule, start_date: day(4), end_date: day(10) },
          shifts,
          held: held(1, 4, 5, 6, 7, 8),
          contracts: new Map([[1, [CONTRACT]]]),
          externalAssignmentsByUser: new Map([[1, elsewhere]]),
        })
      )
    ).toEqual(breaches);
  });

  it('reports a short rest after a night shift, on the day of the next shift', () => {
    const shifts = [shift(1, day(4), '22:00:00', '06:00:00'), shift(2, day(5), '14:00:00', '22:00:00')];
    expect(findSoftRuleBreaches(inputs({ shifts, held: held(1, 1, 2) }))).toEqual([
      { rule: 'restAfterNight', userId: 1, date: day(5), required: 11, actual: 8 },
    ]);
  });

  it('leaves a short rest between two shifts of other schedules to them', () => {
    const elsewhere = [
      { date: day(4), start_time: '22:00:00', end_time: '06:00:00' },
      { date: day(5), start_time: '14:00:00', end_time: '22:00:00' },
    ];
    expect(
      findSoftRuleBreaches(inputs({ held: held(1, 12), externalAssignmentsByUser: new Map([[1, elsewhere]]) }))
    ).toEqual([]);
  });

  it('reports a third schedule in a row with weekend work, this one included', () => {
    const rotationHistory = new Map([[1, { weekend: 2, night: 0 }]]);
    expect(findSoftRuleBreaches(inputs({ held: held(1, 2), rotationHistory }))).toEqual([
      { rule: 'weekendsInARow', userId: 1, date: null, required: 2, actual: 3 },
    ]);
  });

  it('says nothing about a person who does not work on the schedule', () => {
    const elsewhere = FORTNIGHT.map(({ date, start_time, end_time }) => ({ date, start_time, end_time }));
    expect(
      findSoftRuleBreaches(
        inputs({ held: held(2, 1), contracts: new Map([[1, [CONTRACT]]]), externalAssignmentsByUser: new Map([[1, elsewhere]]) })
      )
    ).toEqual([]);
  });
});

describe('SoftRuleService.listForSchedule', () => {
  const list = (loaded: ScheduleInputs | null) => {
    jest.spyOn(AutoScheduleInputLoader.prototype, 'load').mockResolvedValue(loaded);
    const execute = jest.fn().mockResolvedValue([[{ id: 1, name: 'Ann Lee' }], null]);
    return { execute, breaches: new SoftRuleService({ execute } as never).listForSchedule(1) };
  };
  afterEach(() => jest.restoreAllMocks());

  it('names the people, each read once', async () => {
    const everyDay = held(1, ...FORTNIGHT.map((s) => s.id));
    const { execute, breaches } = list(inputs({ held: everyDay, contracts: new Map([[1, [CONTRACT]]]) }));
    expect((await breaches).map((b) => [b.rule, b.userName])).toEqual([
      ['consecutiveDaysOff', 'Ann Lee'],
      ['consecutiveDaysOff', 'Ann Lee'],
      ['daysOff', 'Ann Lee'],
    ]);
    expect(execute.mock.calls).toEqual([[expect.stringContaining('WHERE id IN (1)')]]);
  });

  it.each<[string, ScheduleInputs | null]>([
    ['breaks no rule', inputs({})],
    ['has nothing to load', null],
  ])('reads nobody when the schedule %s', async (_case, loaded) => {
    const { execute, breaches } = list(loaded);
    await expect(breaches).resolves.toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});
