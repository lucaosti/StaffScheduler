/**
 * Unit tests for the auto-schedule problem builder.
 *
 * WHY THESE ARE SEPARATE FROM `autoSchedule.service.test.ts`. Everything here
 * used to be reachable only through `AutoScheduleService.generate`, behind
 * eleven database reads: asking "does a contract limit override the preference
 * default" meant priming a fake pool with a schedule, its shifts, a department,
 * a candidate pool and an equity horizon first. The builder is now a pure
 * function over plain rows, so each question is one call — and a failure names
 * the rule that broke rather than the plumbing that carried it.
 *
 * The service suite still covers the plumbing. These cover the rules.
 *
 * @author Luca Ostinelli
 */

import {
  buildOptimizationProblem,
  carriedLoads,
  creditHeldQualified,
  parseQualifiedStaff,
  parseSkillLevels,
  type EmployeeInputRow,
  type ScheduleInputs,
  type ShiftInputRow,
} from '../services/autoScheduleProblem';
import type { DatedLimits } from '../services/EmploymentContractService';
import type { WorkingTimeLimits } from '../services/WorkingTimeLimitsService';

const SHIFT: ShiftInputRow = {
  id: 10,
  date: '2026-05-01',
  start_time: '08:00',
  end_time: '16:00',
  min_staff: 1,
  max_staff: 5,
};

const EMPLOYEE: EmployeeInputRow = {
  id: 1,
  min_hours_per_week: 0,
};

/** What WorkingTimeLimitsService resolves with nothing configured. */
const DEFAULT_LIMITS: WorkingTimeLimits = {
  maxHoursPerWeek: 40,
  maxConsecutiveDays: 5,
  minRestHoursBetweenShifts: 8,
};

/** The schedule row; the builder reads its dates and status. */
const SCHEDULE = {
  id: 1,
  department_id: 3,
  start_date: '2026-05-01',
  end_date: '2026-05-31',
};

/** Inputs with nothing set but the rows a caller passes in. */
const inputs = (over: Partial<ScheduleInputs> = {}): ScheduleInputs => ({
  schedule: SCHEDULE,
  shifts: [SHIFT],
  employees: [EMPLOYEE],
  pinned: [],
  held: [],
  pairings: [],
  contracts: new Map(),
  // Resolved for every id the tests use; the loader resolves the whole pool.
  workingTimeLimits: new Map([1, 2, 7].map((id) => [id, DEFAULT_LIMITS])),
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

/** A contract stating every limit, so a test can pick the one it is about. */
const FULL_CONTRACT: DatedLimits = {
  from: '2026-01-01',
  to: '2026-05-15',
  maxHoursPerWeek: 20,
  minHoursPerWeek: 8,
  maxHoursPerDay: 6,
  maxConsecutiveDays: 3,
  minHoursBetweenShifts: 11,
  minConsecutiveDaysOff: 2,
  minDaysOffPerPeriod: 8,
  nightWork: false,
};

describe('parseSkillLevels', () => {
  it('reads well-formed name:level pairs', () => {
    expect(parseSkillLevels('Triage:3,Surgery:5')).toEqual({ Triage: 3, Surgery: 5 });
  });

  it('skips a pair whose level is absent rather than reading it as level 0', () => {
    // GROUP_CONCAT emits "name:" when the column is NULL and `Number('')` is 0
    // — a finite number. Reading that as level 0 puts the employee below every
    // requirement, silently disqualifying everyone whose proficiency was never
    // recorded: the precise failure "absent means unknown" exists to prevent.
    expect(parseSkillLevels('Triage:')).toEqual({});
  });

  it('keeps the well-formed entries when only some are malformed', () => {
    // The dangerous shape: a partial parse that looks like it worked.
    expect(parseSkillLevels('Triage:,Surgery:4')).toEqual({ Surgery: 4 });
  });

  it('skips a level that is not a number', () => {
    expect(parseSkillLevels('Triage:senior')).toEqual({});
  });

  it('treats null, undefined and empty as no constraint at all', () => {
    for (const raw of [null, undefined, '']) {
      expect(parseSkillLevels(raw)).toEqual({});
    }
  });
});

describe('parseQualifiedStaff', () => {
  it('reads well-formed name:level:count triples', () => {
    expect(parseQualifiedStaff('Triage:5:1,Surgery:3:2')).toEqual({
      Triage: { level: 5, count: 1 },
      Surgery: { level: 3, count: 2 },
    });
  });

  it('skips a triple with either column absent', () => {
    // "name::" would otherwise parse as level 0 count 0 — a requirement no one
    // stated, applied as though they had.
    for (const raw of ['Triage::', 'Triage:5:', 'Triage::1']) {
      expect(parseQualifiedStaff(raw)).toEqual({});
    }
  });

  it('treats null and empty as no requirement', () => {
    expect(parseQualifiedStaff(null)).toEqual({});
    expect(parseQualifiedStaff('')).toEqual({});
  });
});

describe('carriedLoads', () => {
  const shift = (userId: number, date: string, startTime = '08:00', endTime = '16:00') => ({
    userId,
    date,
    startTime,
    endTime,
  });

  it('measures a deviation from the candidates average, not a raw count', () => {
    // 2026-04-04 and 2026-04-05 are a Saturday and a Sunday.
    const loads = carriedLoads(
      [shift(1, '2026-04-04'), shift(1, '2026-04-05')],
      [1, 2]
    );
    // Average one weekend day each: deviations +1 and −1, shifted so the least
    // loaded sits at zero.
    expect(loads.get(1)!.weekend).toBe(2);
    expect(loads.get(2)!.weekend).toBe(0);
  });

  it('anchors the least-loaded candidate at exactly zero', () => {
    // The normalisation's defining property, and what makes the values safe as
    // CP-SAT load variables: the set is shifted up until the floor is zero,
    // never further. Someone who joined mid-period lands ON that floor —
    // neither owed nor owing — rather than at a negative offset.
    const loads = carriedLoads([shift(1, '2026-04-04'), shift(2, '2026-04-05')], [1, 2, 3]);
    expect(loads.get(3)!.weekend).toBe(0);
    expect(Math.min(...[...loads.values()].map((l) => l.weekend))).toBe(0);
  });

  it('gives two candidates with identical history identical loads', () => {
    // Nothing outside the history may separate two otherwise-equal people —
    // not their id, not their position in the candidate list.
    const loads = carriedLoads([shift(1, '2026-04-04'), shift(2, '2026-04-04')], [1, 2]);
    expect(loads.get(1)).toEqual(loads.get(2));
  });

  it('counts a date once however many shifts it held', () => {
    const loads = carriedLoads(
      [shift(1, '2026-04-04', '08:00', '12:00'), shift(1, '2026-04-04', '13:00', '17:00')],
      [1, 2]
    );
    // The unit is what the person loses: two shifts on one Saturday cost one
    // Saturday.
    expect(loads.get(1)!.weekend).toBe(1);
  });

  it('classifies a midweek night as night and not as weekend', () => {
    // Wednesday 22:00–06:00.
    const loads = carriedLoads([shift(1, '2026-04-08', '22:00', '06:00')], [1, 2]);
    expect(loads.get(1)!.night).toBe(1);
    expect(loads.get(1)!.weekend).toBe(0);
  });

  it('gives every candidate an entry even with no history at all', () => {
    const loads = carriedLoads([], [1, 2, 3]);
    expect([...loads.keys()]).toEqual([1, 2, 3]);
    expect(loads.get(2)).toEqual({ weekend: 0, night: 0 });
  });

  it('ignores rows for someone outside the candidate set', () => {
    // The deviation is measured against the people the solver is choosing
    // between; a stray row must not shift their average.
    const withStray = carriedLoads([shift(99, '2026-04-04')], [1, 2]);
    expect(withStray.get(1)).toEqual({ weekend: 0, night: 0 });
    expect(withStray.get(2)).toEqual({ weekend: 0, night: 0 });
  });

  it('never emits a negative load, whatever the history', () => {
    // The invariant both engines rely on: loads are shifted up until the least
    // loaded candidate sits at zero, so no CP-SAT load variable needs a
    // negative lower bound. The objective minimises max − min, which that
    // shift leaves unchanged.
    const histories = [
      [shift(1, '2026-04-04')],
      [shift(1, '2026-04-04'), shift(1, '2026-04-05'), shift(2, '2026-04-11')],
      [shift(3, '2026-04-08', '22:00', '06:00')],
      [],
    ];
    for (const history of histories) {
      for (const load of carriedLoads(history, [1, 2, 3]).values()) {
        expect(load.weekend).toBeGreaterThanOrEqual(0);
        expect(load.night).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe('buildOptimizationProblem', () => {
  describe('working-time limits', () => {
    it('takes weekly hours, consecutive days and rest from the resolved limits (#838, #883)', () => {
      // Resolved by WorkingTimeLimitsService through the chain ComplianceEngine
      // uses, so the problem carries the number a manual assignment for the
      // same person would be judged against.
      const problem = buildOptimizationProblem(
        inputs({
          workingTimeLimits: new Map([
            [1, { maxHoursPerWeek: 30, maxConsecutiveDays: 4, minRestHoursBetweenShifts: 11 }],
          ]),
        })
      );
      expect(problem.employees[0]).toMatchObject({
        max_hours_per_week: 30,
        max_consecutive_days: 4,
        min_hours_between_shifts: 11,
      });
    });

    it('takes the contract-only limits from each contract, with its dates (#934)', () => {
      // These have no policy or setting layer to resolve through.
      const next: DatedLimits = {
        from: '2026-05-16',
        to: '9999-12-31',
        maxHoursPerWeek: null,
        minHoursPerWeek: null,
        maxHoursPerDay: null,
        maxConsecutiveDays: null,
        minHoursBetweenShifts: null,
        minConsecutiveDaysOff: null,
        minDaysOffPerPeriod: null,
        nightWork: false,
      };
      const problem = buildOptimizationProblem(
        inputs({ contracts: new Map([[1, [FULL_CONTRACT, next]]]) })
      );
      // A limit the contract leaves unset is absent: the engines would read a
      // zero as a real cap and make every day unworkable.
      expect(problem.employees[0].contract_terms).toEqual([
        {
          from: '2026-01-01',
          to: '2026-05-15',
          min_hours_per_week: 8,
          max_hours_per_day: 6,
          min_consecutive_days_off: 2,
          min_days_off_per_period: 8,
        },
        { from: '2026-05-16', to: '9999-12-31' },
      ]);
    });

    it('keeps the preference row minimum hours', () => {
      const problem = buildOptimizationProblem(inputs({ employees: [{ ...EMPLOYEE, min_hours_per_week: 12 }] }));
      expect(problem.employees[0].min_hours_per_week).toBe(12);
    });

    it('applies each employee their own resolved limits', () => {
      const problem = buildOptimizationProblem(
        inputs({
          employees: [EMPLOYEE, { ...EMPLOYEE, id: 2 }],
          workingTimeLimits: new Map([
            [1, DEFAULT_LIMITS],
            [2, { ...DEFAULT_LIMITS, minRestHoursBetweenShifts: 11 }],
          ]),
        })
      );
      expect(problem.employees.map((e) => e.min_hours_between_shifts)).toEqual([8, 11]);
    });

    it('refuses an employee whose limits were never resolved rather than inventing them', () => {
      expect(() => buildOptimizationProblem(inputs({ workingTimeLimits: new Map() }))).toThrow(
        /No working-time limits were resolved for employee 1/
      );
    });

    it('sends no contract terms for an employee with no contract', () => {
      expect(buildOptimizationProblem(inputs()).employees[0].contract_terms).toBeUndefined();
    });
  });

  describe('hourly rate', () => {
    it('converts the DECIMAL string mysql2 returns into a number', () => {
      const problem = buildOptimizationProblem(
        inputs({ employees: [{ ...EMPLOYEE, hourly_rate: '15.50' }] })
      );
      // Forwarding the raw string would make the solver's cost terms compare
      // text rather than money.
      expect(problem.employees[0].hourly_rate).toBe(15.5);
    });

    it('omits the field rather than inventing zero when the column is null', () => {
      // Zero would say this person is free, which is a different claim from
      // "no cost signal recorded".
      for (const rate of [null, undefined]) {
        const problem = buildOptimizationProblem(
          inputs({ employees: [{ ...EMPLOYEE, hourly_rate: rate }] })
        );
        expect(problem.employees[0].hourly_rate).toBeUndefined();
      }
    });
  });

  describe('skills', () => {
    it('reads a shift requirement and an employee proficiency independently', () => {
      const problem = buildOptimizationProblem(
        inputs({
          shifts: [
            {
              ...SHIFT,
              skill_names: 'Triage',
              skill_levels: 'Triage:3',
              qualified_staff: 'Triage:5:1',
            },
          ],
          employees: [{ ...EMPLOYEE, skill_names: 'Triage', skill_levels: 'Triage:4' }],
        })
      );
      expect(problem.shifts[0].required_skills).toEqual(['Triage']);
      expect(problem.shifts[0].required_skill_levels).toEqual({ Triage: 3 });
      expect(problem.shifts[0].qualified_staff).toEqual({ Triage: { level: 5, count: 1 } });
      expect(problem.employees[0].skill_levels).toEqual({ Triage: 4 });
    });

    it('yields an empty list, never [""], for an absent concat column', () => {
      // `''.split(',')` is `['']`, and a phantom skill named "" would make
      // every shift requiring it unstaffable.
      for (const raw of [null, undefined, '']) {
        const problem = buildOptimizationProblem(
          inputs({
            shifts: [{ ...SHIFT, skill_names: raw }],
            employees: [{ ...EMPLOYEE, skill_names: raw }],
          })
        );
        expect(problem.shifts[0].required_skills).toEqual([]);
        expect(problem.employees[0].skills).toEqual([]);
      }
    });
  });

  describe('identity and dates', () => {
    it('stringifies ids, which the engines key their variables by', () => {
      const problem = buildOptimizationProblem(
        inputs({ shifts: [{ ...SHIFT, id: 10 }], employees: [{ ...EMPLOYEE, id: 7 }] })
      );
      expect(problem.shifts[0].id).toBe('10');
      expect(problem.employees[0].id).toBe('7');
    });

    it('passes a date already in YYYY-MM-DD through unchanged', () => {
      expect(buildOptimizationProblem(inputs()).shifts[0].date).toBe('2026-05-01');
      expect(buildOptimizationProblem(inputs()).period).toEqual({ start: '2026-05-01', end: '2026-05-31' });
    });
  });

  describe('per-employee history', () => {
    it('attaches each employee their own unavailability and busy time', () => {
      const problem = buildOptimizationProblem(
        inputs({
          employees: [EMPLOYEE, { ...EMPLOYEE, id: 2 }],
          unavailableByUser: new Map([[1, ['2026-05-02']]]),
          unavailableShiftsByUser: new Map([[2, ['10']]]),
          externalAssignmentsByUser: new Map([
            [2, [{ date: '2026-05-03', start_time: '08:00', end_time: '16:00' }]],
          ]),
        })
      );
      expect(problem.employees[0].unavailable_dates).toEqual(['2026-05-02']);
      expect(problem.employees[0].existing_assignments).toEqual([]);
      expect(problem.employees[1].unavailable_dates).toEqual([]);
      expect(problem.employees[1].unavailable_shift_ids).toEqual(['10']);
      expect(problem.employees[1].existing_assignments).toHaveLength(1);
    });

    it('carries the break of a shift, of the work held on it and of the work elsewhere', () => {
      const [shift] = inputs().shifts;
      const problem = buildOptimizationProblem(
        inputs({
          shifts: [{ ...shift, break_minutes: 30 }],
          held: [{ employee_id: '1', shift_id: '10' }],
          externalAssignmentsByUser: new Map([
            [1, [{ date: '2026-04-30', start_time: '08:00', end_time: '16:00', break_minutes: 45 }]],
          ]),
        })
      );
      expect(problem.shifts[0].break_minutes).toBe(30);
      expect(problem.employees[0].existing_assignments?.map((a) => a.break_minutes)).toEqual([45, 30]);
    });

    it('counts distant work and leave only towards the average hours', () => {
      const averageHours = [{ hours: 42, weeks: 17 }];
      const problem = buildOptimizationProblem(
        inputs({
          workingTimeLimits: new Map([[1, { ...DEFAULT_LIMITS, averageHours }]]),
          held: [{ employee_id: '1', shift_id: '10' }],
          leaveByUser: new Map([[1, ['2026-03-01']]]),
          externalAssignmentsByUser: new Map([
            [1, ['2026-02-01', '2026-04-16', '2026-04-17', '2026-06-14', '2026-06-15'].map((date) => ({ date, start_time: '08:00', end_time: '16:00' }))],
          ]),
        })
      );
      expect(problem.employees[0].existing_assignments?.map((a) => a.date)).toEqual(['2026-04-17', '2026-06-14', '2026-05-01']);
      expect(problem.employees[0].average_hours).toEqual([
        {
          hours: 42,
          weeks: 17,
          counted: {
            '2026-02-01': 480,
            '2026-03-01': 360,
            '2026-04-16': 480,
            '2026-04-17': 480,
            '2026-05-01': 480,
            '2026-06-14': 480,
            '2026-06-15': 480,
          },
        },
      ]);
    });

    it('carries equity load and rotation streak through as distinct fields', () => {
      // Two different questions: a cumulative deviation over a date window,
      // and how many consecutive periods the same person held the category.
      const problem = buildOptimizationProblem(
        inputs({
          carried: new Map([[1, { weekend: 3, night: 0 }]]),
          rotationHistory: new Map([[1, { weekend: 2, night: 1 }]]),
        })
      );
      expect(problem.employees[0].carried_load).toEqual({ weekend: 3, night: 0 });
      expect(problem.employees[0].consecutive_category_periods).toEqual({ weekend: 2, night: 1 });
    });

    it('leaves both absent for an employee with no history, rather than zeroing them', () => {
      const problem = buildOptimizationProblem(inputs());
      expect(problem.employees[0].carried_load).toBeUndefined();
      expect(problem.employees[0].consecutive_category_periods).toBeUndefined();
    });
  });

  describe('problem-level fields', () => {
    it("forwards a published schedule's pinned commitments and pairings verbatim", () => {
      const pinned = [{ employee_id: '1', shift_id: '10' }];
      const pairings = [{ employee_id: '1', other_id: '2', kind: 'requires' as const }];
      const problem = buildOptimizationProblem(
        inputs({ schedule: { ...SCHEDULE, status: 'published' }, pinned, pairings })
      );
      expect(problem.pinned_assignments).toEqual(pinned);
      expect(problem.pairings).toEqual(pairings);
    });

    it('sends preferences as a map keyed by employee id, not an array', () => {
      // Both engines index it by id — the Python solver with `id not in
      // self.preferences`. The array literal that used to sit here was the
      // reason the whole problem had to be cast through `as never`.
      const preferences = buildOptimizationProblem(inputs()).preferences;
      expect(Array.isArray(preferences)).toBe(false);
      expect(preferences).toEqual({});
    });

    it.each([
      ['03:59', 'night'],
      ['04:00', 'morning'],
      ['11:59', 'morning'],
      ['12:00', 'afternoon'],
      ['17:59', 'afternoon'],
      ['18:00', 'night'],
      ['00:00', 'night'],
    ] as const)('counts a shift that starts at %s as a %s', (start_time, timeOfDay) => {
      // 2026-05-01 is a Friday.
      const slots = (['morning', 'afternoon', 'night'] as const).map((time) => ({
        userId: 1,
        weekday: 5,
        timeOfDay: time,
        wish: time === timeOfDay ? ('preferred' as const) : ('avoided' as const),
      }));
      const problem = buildOptimizationProblem(
        inputs({ shifts: [{ ...SHIFT, date: '2026-05-01', start_time }], shiftPreferences: slots })
      );
      expect(problem.preferences).toEqual({
        '1': { employee_id: '1', preferred_shifts: ['10'], avoid_shifts: [] },
      });
    });

    it('applies a preference to every shift of that weekday and time, and to no other', () => {
      const shifts = ['2026-05-01', '2026-05-02', '2026-05-08'].map((date, i) => ({
        ...SHIFT,
        id: 10 + i,
        date,
        start_time: '08:00',
      }));
      const problem = buildOptimizationProblem(
        inputs({ shifts, shiftPreferences: [{ userId: 1, weekday: 5, timeOfDay: 'morning', wish: 'avoided' }] })
      );
      expect(problem.preferences).toEqual({
        '1': { employee_id: '1', preferred_shifts: [], avoid_shifts: ['10', '12'] },
      });
    });

    it('states no problem-wide limit: every employee carries their own', () => {
      // A problem-wide 8 h here was the defect (#838): the engines applied it
      // to everyone, whatever their contract or the organization's policy.
      expect(buildOptimizationProblem(inputs()).constraints).toEqual({});
    });

    it('does not share one constraints object between two problems', () => {
      // A shared literal would let an engine that annotates the problem in
      // place leak that annotation into the next run.
      const first = buildOptimizationProblem(inputs());
      const second = buildOptimizationProblem(inputs());
      expect(first.constraints).not.toBe(second.constraints);
    });

    it('builds an empty problem without throwing when nothing is schedulable', () => {
      const problem = buildOptimizationProblem(inputs({ shifts: [], employees: [] }));
      expect(problem.shifts).toEqual([]);
      expect(problem.employees).toEqual([]);
    });
  });
});

/**
 * A draft's held rows are fixed work (#963): left out of the problem, a
 * manual assignment or an earlier run's output was invisible to the solve
 * while INSERT IGNORE kept it, and a second generate stacked a second
 * solution on the first.
 */
describe('held work on the schedule', () => {
  const morning: ShiftInputRow = { ...SHIFT, id: 11, date: '2026-05-02', min_staff: 2, max_staff: 2 };
  const held = [
    { employee_id: '1', shift_id: '11' },
    // A row on a shift the schedule no longer has takes no seat and no time.
    { employee_id: '1', shift_id: '404' },
  ];

  it("takes the held seats and adds the time to the holder's existing work on a draft", () => {
    const problem = buildOptimizationProblem(
      inputs({
        shifts: [SHIFT, morning],
        held: [...held, { employee_id: '1', shift_id: '10' }],
        pinned: [{ employee_id: '1', shift_id: '11' }],
        externalAssignmentsByUser: new Map([
          [1, [{ date: '2026-04-30', start_time: '08:00', end_time: '16:00' }]],
        ]),
      })
    );
    expect(problem.shifts.map((s) => [s.id, s.min_staff, s.max_staff])).toEqual([
      ['10', 0, 4],
      ['11', 1, 1],
    ]);
    expect(problem.shifts.map((s) => s.held_employee_ids)).toEqual([['1'], ['1']]);
    expect(problem.employees[0].existing_assignments).toEqual([
      { date: '2026-04-30', start_time: '08:00', end_time: '16:00' },
      { date: '2026-05-02', start_time: '08:00', end_time: '16:00' },
      { date: '2026-05-01', start_time: '08:00', end_time: '16:00' },
    ]);
    // Already fixed above; a pin would reward a pairing the fixed copy forbids.
    expect(problem.pinned_assignments).toEqual([]);
  });

  it('never takes more seats than the shift has', () => {
    const problem = buildOptimizationProblem(
      inputs({
        shifts: [{ ...morning, min_staff: 0, max_staff: 1 }],
        held: [held[0], { employee_id: '2', shift_id: '11' }],
      })
    );
    expect(problem.shifts[0]).toMatchObject({ min_staff: 0, max_staff: 0 });
  });

  it("leaves a published schedule's rows to the pins its proposal weighs", () => {
    const pinned = [{ employee_id: '1', shift_id: '11' }];
    const problem = buildOptimizationProblem(
      inputs({ schedule: { ...SCHEDULE, status: 'published' }, shifts: [SHIFT, morning], held, pinned })
    );
    expect(problem.shifts[1]).toMatchObject({ min_staff: 2, max_staff: 2, held_employee_ids: [] });
    expect(problem.employees[0].existing_assignments).toEqual([]);
    expect(problem.pinned_assignments).toEqual(pinned);
  });

  it('keeps a completed shift of a published schedule as fixed work (#1062)', () => {
    const problem = buildOptimizationProblem(
      inputs({
        schedule: { ...SCHEDULE, status: 'published' },
        shifts: [SHIFT, morning],
        held: [{ ...held[0], completed: true }, { employee_id: '1', shift_id: '10', completed: false }],
      })
    );
    expect(problem.shifts.map((s) => s.held_employee_ids)).toEqual([[], ['1']]);
    expect(problem.shifts[1]).toMatchObject({ min_staff: 1, max_staff: 1 });
    expect(problem.employees[0].existing_assignments).toEqual([
      { date: '2026-05-02', start_time: '08:00', end_time: '16:00' },
    ]);
  });
});

/**
 * Held people count toward a shift's "at least N at level L" (#974): the
 * seats they take were already subtracted, the qualification they bring was
 * not, so a re-generation hunted for a second senior the shift did not need.
 */
describe('creditHeldQualified', () => {
  const req = { Nursing: { level: 2, count: 2 }, Triage: { level: 1, count: 1 } };
  const holder = (skill_levels: string | null | undefined) => ({ employee_id: '1', shift_id: '10', skill_levels });

  it('lowers each requirement by the holders who meet it and drops one fully met', () => {
    expect(creditHeldQualified(req, [holder('Nursing:2,Triage:1')])).toEqual({ Nursing: { level: 2, count: 1 } });
  });

  it('does not credit a lower level, an unrecorded level, another skill, or no skills at all', () => {
    for (const levels of ['Nursing:1', 'Nursing:', 'Surgery:5', null, undefined]) {
      expect(creditHeldQualified(req, [holder(levels)])).toEqual(req);
    }
  });

  it('reaches the problem for a draft, and not for a published schedule', () => {
    const shift: ShiftInputRow = { ...SHIFT, qualified_staff: 'Nursing:2:1' };
    const held = [{ employee_id: '1', shift_id: '10', skill_levels: 'Nursing:3' }];
    expect(buildOptimizationProblem(inputs({ shifts: [shift], held })).shifts[0].qualified_staff).toEqual({});
    expect(
      buildOptimizationProblem(inputs({ schedule: { ...SCHEDULE, status: 'published' }, shifts: [shift], held }))
        .shifts[0].qualified_staff
    ).toEqual({ Nursing: { level: 2, count: 1 } });
  });
});
