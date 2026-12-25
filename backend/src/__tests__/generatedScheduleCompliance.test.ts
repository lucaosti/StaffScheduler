/**
 * Unit tests for the check a generated schedule passes before it is persisted
 * (#963): how a run is handed to the placement check, how its refusals are
 * split off and described, and that an engine inventing a shift or person fails
 * the run. What makes a placement unfit is placement.test.ts's subject.
 *
 * @author Luca Ostinelli
 */

import { describeWithheld, listWithheld, withholdUnplaceable } from '../services/generatedScheduleCompliance';
import { findUnplaceable } from '../services/placement';
import type { ScheduleInputs, ShiftInputRow } from '../services/autoScheduleProblem';
import type { ScheduleAssignment } from '../optimization/types';
import { OptimizationFailedError } from '../errors';
import { logger } from '../config/logger';

jest.mock('../services/placement', () => ({ findUnplaceable: jest.fn() }));

const DB = {} as never;

const shift = (id: number, date: string, start_time: string, end_time: string): ShiftInputRow => ({
  id,
  date,
  start_time,
  end_time,
  min_staff: 1,
  max_staff: 1,
});

const SCHEDULE = { id: 1, department_id: 3, start_date: '2026-05-01', end_date: '2026-05-31', status: 'draft' };

const inputs = (over: Partial<ScheduleInputs> = {}): ScheduleInputs => ({
  schedule: SCHEDULE,
  shifts: [],
  employees: [
    { id: 1, min_hours_per_week: 0 },
    { id: 2, min_hours_per_week: 0 },
  ],
  pinned: [],
  held: [],
  pairings: [],
  contracts: new Map(),
  workingTimeLimits: new Map(),
  unavailableByUser: new Map(),
  leaveByUser: new Map(),
  barredShiftsByUser: new Map(),
  unavailableShiftsByUser: new Map(),
  shiftPreferences: [],
  externalAssignmentsByUser: new Map(),
  carried: new Map(),
  rotationHistory: new Map(),
  ...over,
});

/** The engines' output shape; only the two ids matter to the check. */
const a = (shiftId: number, employeeId = 1): ScheduleAssignment => ({
  employeeId: String(employeeId),
  shiftId: String(shiftId),
  date: '',
  startTime: '',
  endTime: '',
  hours: 0,
});

describe('withholdUnplaceable', () => {
  it("splits off what no longer fits, keeping the engine's order", async () => {
    (findUnplaceable as jest.Mock).mockResolvedValueOnce([
      { shiftId: 2, userId: 1, message: 'in words', violations: [{ code: 'OVERLAP', message: 'it overlaps' }] },
    ]);
    const { kept, withheld } = await withholdUnplaceable(
      DB,
      inputs({ shifts: [1, 2, 3].map((d) => shift(d, `2026-05-0${d}`, '08:00', '16:00')) }),
      [a(3), a(2), a(2, 2), a(1)]
    );
    expect(kept.map((x) => [x.shiftId, x.employeeId])).toEqual([['3', '1'], ['2', '2'], ['1', '1']]);
    expect(withheld).toEqual([{ userId: 1, shiftId: 2, rules: ['OVERLAP'], violations: ['OVERLAP: it overlaps'] }]);
  });

  it.each([
    ['adds to a draft', 'draft', false],
    ['replaces what a published schedule holds', 'published', true],
  ])('checks the run as a plan that %s', async (_case, status, replaces) => {
    (findUnplaceable as jest.Mock).mockResolvedValueOnce([]);
    const shifts = [shift(1, '2026-05-01', '08:00', '16:00')];
    await withholdUnplaceable(DB, inputs({ schedule: { ...SCHEDULE, status }, shifts }), [a(1)]);
    expect(findUnplaceable).toHaveBeenCalledWith(DB, [{ userId: 1, shiftId: 1 }], { plan: { scheduleId: 1, replaces } });
  });

  it('fails the run when the engine assigned a shift or person it was never given', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    await expect(
      withholdUnplaceable(DB, inputs({ shifts: [shift(1, '2026-05-01', '08:00', '16:00')] }), [
        a(1),
        a(99),
        a(1, 7),
      ])
    ).rejects.toThrow(OptimizationFailedError);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('2 assignment(s) to shifts or people it was never given'));
    expect(findUnplaceable).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('describeWithheld / listWithheld', () => {
  const withheld = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      userId: 1,
      shiftId: i + 1,
      rules: ['MIN_REST_HOURS'],
      violations: ['MIN_REST_HOURS: short'],
    }));

  it('names every withheld assignment up to five', () => {
    expect(describeWithheld(withheld(1))).toBe(
      'Withheld 1 generated assignment(s) that do not fit: user 1 on shift 1 (MIN_REST_HOURS: short)'
    );
  });

  it('summarises the rest beyond the limit', () => {
    const reason = describeWithheld(withheld(7));
    expect(reason).toContain('user 1 on shift 5 (MIN_REST_HOURS: short); and 2 more');
    expect(reason).not.toContain('shift 6');
    expect(listWithheld(withheld(3), 1)).toBe('user 1 on shift 1 (MIN_REST_HOURS: short); and 2 more');
  });
});
