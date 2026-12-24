/**
 * AutoScheduleService unit tests (F09).
 *
 * The orchestrator stitches a dozen SQL queries, the optimizer call and the
 * bulk-insert transaction together. The optimizer is mocked so the test stays
 * deterministic and the subject is the data plumbing.
 *
 * WHY THE POOL IS MOCKED BY QUERY AND NOT BY CALL ORDER. These tests used to
 * chain `mockResolvedValueOnce` in the order the service happens to issue its
 * reads. Every query added to the service then shifted every later response by
 * one, silently handing the shifts result to the employees read — and the
 * failure surfaced as a nonsense assertion far from its cause. That happened
 * four times in one week, once per feature that needed a new read. Dispatching
 * on a distinctive fragment of each statement makes the fixtures
 * order-independent, and an unrecognised query THROWS rather than returning
 * undefined, so the next new read announces itself instead of corrupting a
 * neighbour.
 */

import { AutoScheduleService } from '../services/AutoScheduleService';
import { ScheduleOptimizer } from '../optimization/ScheduleOptimizerORTools';
import { config } from '../config';
import { logger } from '../config/logger';
import { spawn } from 'child_process';
import { driverDate } from './helpers/driverDate';
import { OptimizationFailedError } from '../errors';
import { registry } from '../observability/metrics';

// The refusal of an archived schedule is archivedSchedules.test.ts's subject.
jest.mock('../services/archivedSchedules', () => ({
  ...jest.requireActual('../services/archivedSchedules'),
  lockOpenSchedule: async () => undefined,
}));

jest.mock('../services/AuditLogService');
jest.mock('../optimization/ScheduleOptimizerORTools');
// Only the #811 test below reaches a real optimize(); everywhere else the
// optimizer is mocked whole and never spawns anything.
jest.mock('child_process', () => ({ spawn: jest.fn() }));

const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
    // The per-schedule generation lock (GET_LOCK / RELEASE_LOCK): granted.
    query: jest.fn().mockResolvedValue([[{ acquired: 1 }], null]),
  };
  // `conn.execute` sees the writes only: a read inside the transaction is
  // answered by the same fixtures as one on the pool.
  const onConnection = (sql: string, params: unknown[]) =>
    (/^\s*SELECT/.test(sql) ? execute : conn.execute)(sql, params);
  return {
    pool: { execute, getConnection: jest.fn().mockResolvedValue({ ...conn, execute: onConnection }) } as never,
    execute,
    conn,
  };
};

type Rows = Array<Record<string, unknown>>;

interface Fixtures {
  schedule?: Rows;
  deptOrgUnit?: Rows;
  loanedIn?: Rows;
  shifts?: Rows;
  employees?: Rows;
  /** Live assignments already on the schedule; `is_pinned` marks the commitments. */
  held?: Rows;
  pairings?: Rows;
  contracts?: Rows;
  /** WorkingTimeLimitsService's three organization- and person-level reads. */
  preferences?: Rows;
  settings?: Rows;
  policies?: Rows;
  unavailability?: Rows;
  history?: Rows;
  predecessor?: Rows;
  external?: Rows;
  proposal?: Rows;
  /** Answers the rotation walk's re-fetch of each predecessor schedule row. */
  rotationPredecessorRow?: Rows;
  /** Answers the rotation walk's per-predecessor-period worked-shifts read. */
  rotationWorked?: Rows;
  /** The placement check's own reads: everyone's work, and who is on the shifts already. */
  recheck?: Rows;
  seats?: Rows;
  /** The row locks taken before the placement check. */
  locks?: Rows;
  /** The shifts a skill policy or a lapsed skill bars each candidate from. */
  barred?: Rows;
  /** When each candidate would rather work, or rather not. */
  shiftPreferences?: Rows;
}

/**
 * Which fixture answers which statement.
 *
 * Ordered most-specific first: several of these read `shift_assignments`, so
 * the fragment identifying one must not also appear in another. The
 * predecessor lookup and the schedule read both select from `schedules`, hence
 * matching on a leading clause rather than the table name.
 */
const MATCHERS: Array<[keyof Fixtures, string]> = [
  ['locks', 'FOR UPDATE'],
  ['locks', 'FROM schedules WHERE id IN'],
  ['barred', '-- shifts a skill policy or a lapsed skill bars each candidate from'],
  ['schedule', 'FROM schedules WHERE id = ?'],
  ['predecessor', 'SELECT id FROM schedules'],
  ['deptOrgUnit', 'SELECT org_unit_id FROM departments'],
  ['loanedIn', 'FROM employee_loans'],
  ['shifts', 'GROUP BY s.id'],
  ['employees', 'FROM users u'],
  ['held', '-- assignments already held on this schedule'],
  ['pairings', 'employee_pairings'],
  ['contracts', 'user_employment_contracts'],
  ['preferences', 'FROM user_preferences'],
  ['shiftPreferences', 'FROM user_shift_preferences'],
  ['settings', 'FROM system_settings'],
  ['policies', 'FROM policies'],
  ['unavailability', 'user_unavailability'],
  ['history', 'INTERVAL 90 DAY'],
  ['external', 'AND NOT (sc.department_id = ? AND sc.id <> ?'],
  ['proposal', 'schedule_replan_proposals'],
  ['rotationPredecessorRow', 'FROM schedules AS sc WHERE sc.id = ?'],
  ['rotationWorked', 'rotation streak: shifts worked in this predecessor period'],
  ['shifts', '-- placement: the shifts'],
  ['seats', '-- placement: the seats taken'],
  ['recheck', '-- placement: the work people hold'],
];

const SCHEDULE_ROW = {
  id: 1,
  department_id: 3,
  start_date: '2026-05-01',
  end_date: '2026-05-31',
};

const SHIFT_ROW = {
  id: 10,
  date: '2026-05-01',
  start_time: '08:00',
  end_time: '16:00',
  min_staff: 1,
  max_staff: 5,
  department_id: 3,
  skill_names: '',
};

const EMPLOYEE_ROW = {
  id: 1,
  skill_names: '',
  min_hours_per_week: 0,
};

/**
 * Answers each read from the fixture that matches it.
 *
 * Everything defaults to empty, so a test states only what it is about. An
 * unmatched statement throws by design — see the file header.
 */
const primeQueries = (execute: jest.Mock, fixtures: Fixtures = {}) => {
  const table: Fixtures = {
    schedule: [SCHEDULE_ROW],
    // No org-unit bridge by default — the loan pool then stays untouched,
    // matching every existing test's expectations unless a test opts in.
    deptOrgUnit: [],
    loanedIn: [],
    shifts: [SHIFT_ROW],
    employees: [EMPLOYEE_ROW],
    ...fixtures,
  };
  execute.mockImplementation(async (sql: string) => {
    const hit = MATCHERS.find(([, fragment]) => sql.includes(fragment));
    if (!hit) throw new Error(`no fixture matches this query:\n${sql}`);
    return [table[hit[0]] ?? [], null];
  });
};

/** The call the service made for a given read, as `[sql, params]`. */
const queryFor = (execute: jest.Mock, key: keyof Fixtures): [string, unknown[]] => {
  const fragment = MATCHERS.find(([name]) => name === key)![1];
  const call = execute.mock.calls.find((c) => String(c[0]).includes(fragment));
  if (!call) throw new Error(`the service never issued the ${key} query`);
  return call as [string, unknown[]];
};

const wasQueried = (execute: jest.Mock, key: keyof Fixtures): boolean => {
  const fragment = MATCHERS.find(([name]) => name === key)![1];
  return execute.mock.calls.some((c) => String(c[0]).includes(fragment));
};

/**
 * The problem the optimizer was handed, whichever engine ran.
 *
 * Tests placed inside the "engine selection" describe inherit its
 * OPTIMIZATION_ENGINE, so asserting against `generateGreedySchedule` alone
 * passes locally and fails in CI when or-tools is selected and the greedy is
 * never called. Reading from whichever path received the call makes the
 * assertion about the PROBLEM, which is the subject, rather than about engine
 * selection, which is not.
 */
const lastProblemGiven = (): any => {
  const instance = (ScheduleOptimizer as jest.Mock).mock.results.at(-1)!.value;
  const call =
    instance.generateGreedySchedule.mock.calls.at(-1) ?? instance.optimize.mock.calls.at(-1);
  if (!call) throw new Error('the optimizer was never called');
  return call[0];
};

describe('AutoScheduleService.generate', () => {
  const originalEngine = config.optimization.engine;

  beforeEach(() => {
    // These plumbing tests assert on the greedy path; select it explicitly so
    // the default 'or-tools' route (which would call optimize()) is bypassed.
    config.optimization.engine = 'greedy';
    // Two assignments, of which only those to shifts and people the problem
    // contains are returned: an engine answering with ids it was never given
    // fails the run (#963), and most tests here state one shift and one person.
    const answer = (problem: { shifts: Array<{ id: string }>; employees: Array<{ id: string }> }) =>
      [
        { shiftId: '10', employeeId: '1' },
        { shiftId: '11', employeeId: '2' },
      ].filter(
        (a) =>
          problem.shifts.some((s) => s.id === a.shiftId) && problem.employees.some((e) => e.id === a.employeeId)
      );
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockImplementation(async (problem) => answer(problem)),
      optimize: jest
        .fn()
        .mockImplementation(async (problem) => ({ status: 'OPTIMAL', assignments: answer(problem) })),
    }));
  });

  afterEach(() => {
    config.optimization.engine = originalEngine;
  });

  it('throws when the schedule does not exist', async () => {
    const { pool, execute } = makePool();
    primeQueries(execute, { schedule: [] });
    await expect(new AutoScheduleService(pool).generate(99, 1)).rejects.toThrow(
      /Schedule not found/
    );
  });

  it('returns EMPTY when the schedule has no shifts', async () => {
    const { pool, execute } = makePool();
    primeQueries(execute, { shifts: [] });
    const out = await new AutoScheduleService(pool).generate(1, 7);
    expect(out.status).toBe('EMPTY');
    expect(out.totalShifts).toBe(0);
    expect(out.assignmentsCreated).toBe(0);
  });

  it('runs the optimizer and persists each returned assignment', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [
        { ...SHIFT_ROW, min_staff: 2, skill_names: 'Triage' },
        {
          ...SHIFT_ROW,
          id: 11,
          start_time: '16:00',
          end_time: '23:59',
          max_staff: 4,
          skill_names: null,
        },
      ],
      // Employee 2 is the mocked engine's taker of shift 11: an assignment to
      // someone outside the candidate pool would be withheld (#963).
      employees: [{ ...EMPLOYEE_ROW, skill_names: 'Triage' }, { ...EMPLOYEE_ROW, id: 2 }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 2 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.status).toBe('OK');
    expect(out.totalShifts).toBe(2);
    expect(out.assignmentsCreated).toBe(2);
    // Two of the three required seats, not two people over two shifts (#980).
    expect(out.coveragePercentage).toBe(66);
    expect(out.engine).toBe('greedy');
    expect(out.degraded).toBe(false);
    expect(conn.commit).toHaveBeenCalled();
  });

  /**
   * Approving an employee loan must actually change who is schedulable, not
   * just the loan row's own status. `departments.org_unit_id` bridges a
   * loan's org-unit scope to the shift's department scope, so a person on an
   * approved loan INTO that org unit must be a scheduling candidate exactly
   * like a real department member — even though they have no
   * `user_departments` row.
   */
  it('admits a person on an approved loan into the bridged org unit as a candidate', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      deptOrgUnit: [{ org_unit_id: 55 }],
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11, date: '2026-05-02' }],
      loanedIn: [42, 43].map((user_id) => ({
        user_id, start_date: driverDate('2026-05-02'), end_date: driverDate('2026-05-02'),
      })),
      employees: [
        { ...EMPLOYEE_ROW, member_of: 3 },
        { ...EMPLOYEE_ROW, id: 42, member_of: null },
        { ...EMPLOYEE_ROW, id: 43, member_of: 3 },
      ],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    await new AutoScheduleService(pool).generate(1, 7);

    const [sql, params] = queryFor(execute, 'loanedIn');
    expect(sql).toMatch(/to_org_unit_id = \?/);
    expect(params[0]).toBe(55);

    const [empSql] = queryFor(execute, 'employees');
    expect(empSql).toMatch(/LEFT JOIN user_departments ud/);
    expect(empSql).toMatch(/u\.id IN \(42,43\)/);

    // Only on the days of the loan (#1196); a member stays free on the others.
    const problem = lastProblemGiven();
    expect(problem.employees.map((e: any) => [e.id, e.unavailable_dates])).toEqual([
      ['1', []],
      ['42', ['2026-05-01']],
      ['43', []],
    ]);
  });

  /**
   * REGRESSION (#716). `schedules.start_date` is a DATE column and the pool is
   * built without `dateStrings`, so mysql2 hands the value over as a
   * JavaScript `Date` — never a string. The period was converted for the two
   * lookups that need `YYYY-MM-DD` with `String(value).slice(0, 10)`, which on
   * a Date yields `'Fri May 01'`: not a date, and unparseable by MySQL.
   *
   * The consequence was silent and total. `listLoansInto` matched no
   * loan, so approving one never made anyone schedulable; `resolveLimitsForPeriod`
   * matched no contract, so every employee fell back to the `user_preferences`
   * defaults that contracts exist to replace. Both features appeared to work
   * and produced a plausible schedule built on the wrong limits.
   *
   * Every pre-existing fixture states these columns as STRINGS, which is the
   * one shape where the old conversion happened to be right — which is exactly
   * why 933 lines of tests never saw it. These feed the driver's real shape.
   */
  /**
   * The limits the problem carries come from the chain ComplianceEngine uses
   * (#838, #883). They were `COALESCE(preference, 40)`, `COALESCE(preference,
   * 5)` and a constant 8 h of rest for everyone, so neither a contract's rest
   * nor the organization's policies and settings reached either engine.
   */
  describe('working-time limits (#838, #883)', () => {
    it('resolves each limit through preference, policy and system setting', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        preferences: [{ user_id: 1, max_hours_per_week: 30, max_consecutive_days: null }],
        policies: [{ policy_key: 'min_rest_hours', policy_value: '{"hours": 11}' }],
        settings: [{ key: 'max_consecutive_days', value: '4' }],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const problem = lastProblemGiven();
      expect(problem.employees[0]).toMatchObject({
        max_hours_per_week: 30,
        max_consecutive_days: 4,
        min_hours_between_shifts: 11,
      });
      expect(problem.constraints).toEqual({});
    });

    it("gives an 11 h-rest contract 11 h, above the organization's policy", async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        contracts: [{ user_id: 1, id: 9, name: 'Night nurse', is_active: 1, min_hours_between_shifts: 11 }],
        policies: [{ policy_key: 'min_rest_hours', policy_value: '{"hours": 9}' }],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      expect(lastProblemGiven().employees[0].min_hours_between_shifts).toBe(11);
    });

    it('falls back to the defaults ComplianceEngine uses when nothing is configured', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute);
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      expect(lastProblemGiven().employees[0]).toMatchObject({
        max_hours_per_week: 40,
        max_consecutive_days: 5,
        min_hours_between_shifts: 8,
      });
    });
  });

  describe('schedule period conversion (mysql2 hands DATE columns over as Date)', () => {
    // Local midnight, matching how mysql2 materialises a DATE, so the
    // assertion does not depend on the machine's timezone.
    const dateSchedule = [
      {
        ...SCHEDULE_ROW,
        start_date: new Date(2026, 4, 1),
        end_date: new Date(2026, 4, 31),
      },
    ];

    it('passes YYYY-MM-DD to the loan lookup, not a stringified Date', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { schedule: dateSchedule, deptOrgUnit: [{ org_unit_id: 55 }] });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // listLoansInto binds [orgUnitId, endDate, startDate].
      expect(queryFor(execute, 'loanedIn')[1]).toEqual([55, '2026-05-31', '2026-05-01']);
    });

    it('passes YYYY-MM-DD to the contract-limit lookup, not a stringified Date', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { schedule: dateSchedule });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // resolveForPeriod binds [endDate, startDate].
      expect(queryFor(execute, 'contracts')[1]).toEqual(['2026-05-31', '2026-05-01']);
    });

    it('still handles a period that arrives as a string', async () => {
      // Seeds, JSON payloads and fixtures deliver the same columns as strings;
      // the conversion has to accept both shapes rather than trade one for the
      // other.
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { deptOrgUnit: [{ org_unit_id: 55 }] });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      expect(queryFor(execute, 'loanedIn')[1]).toEqual([55, '2026-05-31', '2026-05-01']);
    });
  });

  it('skips the loan lookup entirely when the department has no org-unit bridge', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, { deptOrgUnit: [] });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    await new AutoScheduleService(pool).generate(1, 7);

    expect(wasQueried(execute, 'loanedIn')).toBe(false);
  });

  /**
   * A PUBLISHED schedule is not re-planned in place. Applying first and
   * reporting afterwards means the change to people's commitments has already
   * happened by the time the planner can judge it — so the run records a plan
   * and writes nothing.
   */
  it('proposes rather than applies when the schedule is published', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      schedule: [{ ...SCHEDULE_ROW, status: 'published' }],
      proposal: [
        {
          id: 44,
          schedule_id: 1,
          proposed_by: 7,
          status: 'pending',
          engine: 'greedy',
          payload: JSON.stringify({
            assignments: [{ shiftId: 10, userId: 1 }],
            brokenCommitments: [],
            keptCommitments: 0,
            totalShifts: 1,
          }),
          decided_by: null,
          decision_reason: null,
          created_at: 't',
        },
      ],
    });
    // The proposal's own transaction (supersede + insert).
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null])
      .mockResolvedValueOnce([{ insertId: 44 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.status).toBe('PROPOSED');
    expect(out.proposalId).toBe(44);
    // Nothing was created. Reporting the proposed count here would say work
    // happened that has not.
    expect(out.assignmentsCreated).toBe(0);
    expect(
      conn.execute.mock.calls.some((c) => String(c[0]).includes('INTO shift_assignments'))
    ).toBe(false);
  });

  it('persists with one multi-row INSERT, once the shifts, the schedule and then the people are locked', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      locks: [{ id: 10, schedule_id: 1 }, { id: 11, schedule_id: 1 }],
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11 }],
      employees: [EMPLOYEE_ROW, { ...EMPLOYEE_ROW, id: 2 }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 2 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    // Two assignments -> ONE statement with two value groups, not two statements.
    const inserts = conn.execute.mock.calls.filter(([statement]) => String(statement).startsWith('INSERT'));
    expect(inserts).toHaveLength(1);
    const [sql, params] = conn.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/VALUES \(\?, \?, \?, \?\), \(\?, \?, \?, \?\)/);
    expect(params).toHaveLength(8); // 4 bound values per row
    expect(out.assignmentsCreated).toBe(2);

    // A read before the locks would fix a snapshot without what the previous holder committed.
    const reads = execute.mock.calls.map(([read]) => String(read));
    const position = (fragment: string) => reads.findIndex((read) => read.includes(fragment));
    const order = [
      'FROM shifts WHERE id IN (10,11) ORDER BY id FOR UPDATE',
      'FROM schedules WHERE id IN (1) ORDER BY id FOR SHARE',
      'SELECT status FROM schedules WHERE id = ?',
      'FROM users WHERE id IN (1,2)',
      '-- placement: the shifts',
    ].map(position);
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  /**
   * A month is not independent of the one before it: rest, consecutive days
   * and weekly hours all run across the boundary. WHICH schedule precedes this
   * one used to be answered by taking every other schedule in the window with
   * no filter on its status, so drafts and abandoned generations counted
   * alongside what actually happened.
   */
  describe('boundary continuity', () => {
    it("skips only this department's competing drafts, never the resolved predecessor", async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { predecessor: [{ id: 77 }] });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const [sql, params] = queryFor(execute, 'external');
      // A same-department draft that is not the chosen predecessor must stop
      // constraining anything: at most one of several candidate generations
      // will ever be published, and counting them all inflates one person's
      // history at the boundary by however many exist. Another department's
      // draft is a second unit planning the same person, and counts (#963);
      // an archived same-department schedule counts only if it was published.
      expect(sql).toContain(
        "AND NOT (sc.department_id = ? AND sc.id <> ?\n" +
          "                       AND (sc.status = 'draft' OR (sc.status = 'archived' AND sc.published_at IS NULL)))"
      );
      expect(params[1]).toBe(3);
      expect(params[2]).toBe(77);
    });

    it('prefers the schedule the manager chose over the default', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { schedule: [{ ...SCHEDULE_ROW, previous_schedule_id: 42 }] });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // The default lookup is skipped entirely: an explicit choice is the
      // answer, and when several generations cover the period only the manager
      // knows which one happened.
      expect(wasQueried(execute, 'predecessor')).toBe(false);
      expect(queryFor(execute, 'external')[1][2]).toBe(42);
    });

    it('resolves the default from published schedules ending before this one starts', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { predecessor: [{ id: 77 }] });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const [sql, params] = queryFor(execute, 'predecessor');
      // Published, because an unpublished draft is not what happened — and
      // defaulting to one would silently pick a single candidate generation
      // out of several, which is what the explicit column exists to prevent.
      expect(sql).toContain("status = 'published'");
      expect(sql).toContain('end_date <');
      expect(params).toEqual([3, 1, '2026-05-01']);
    });

    it('matches nothing rather than dropping the filter when there is no predecessor', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute);
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // A NULL here would make `sc.id = NULL` unknown and silently drop the
      // OR branch — the same result by accident rather than by intent, and
      // the wrong one the day the branch matters.
      expect(queryFor(execute, 'external')[1][2]).toBe(0);
    });
  });

  /**
   * Equity measured across months rather than reset by each one.
   *
   * Without carried history "weekend work is spread evenly" was true of every
   * month in isolation and could be false of the year: the same person could
   * take the unpopular end every month with nothing in the objective noticing.
   */
  describe('carried equity history', () => {
    const twoEmployees = { employees: [EMPLOYEE_ROW, { ...EMPLOYEE_ROW, id: 2 }] };

    it('reads the horizon from published schedules only, before this period', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, twoEmployees);
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const [sql, params] = queryFor(execute, 'history');
      // A draft's weekends would otherwise follow someone into the next month
      // having never been worked.
      expect(sql).toContain("sc.status = 'published'");
      expect(sql).toContain('INTERVAL 90 DAY');
      expect(sql).toContain('s.date < ?');
      expect(params).toEqual([1, '2026-05-01', '2026-05-01']);
    });

    it("carries a deviation from the candidates' average, not a raw count", async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        // Employee 1 worked two weekend days; employee 2 worked none.
        history: [
          { user_id: 1, date: '2026-04-04', start_time: '08:00', end_time: '16:00' },
          { user_id: 1, date: '2026-04-05', start_time: '08:00', end_time: '16:00' },
        ],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const problem = lastProblemGiven();
      // The average is 1, so the deviations are +1 and −1; normalised so the
      // least loaded sits at zero they become 2 and 0. The spread the
      // objective minimises is unchanged by that shift, and no load variable
      // needs a negative lower bound.
      expect(problem.employees[0].carried_load.weekend).toBe(2);
      expect(problem.employees[1].carried_load.weekend).toBe(0);
    });

    it('starts everyone level when the history is even', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        history: [
          { user_id: 1, date: '2026-04-04', start_time: '08:00', end_time: '16:00' },
          { user_id: 2, date: '2026-04-05', start_time: '08:00', end_time: '16:00' },
        ],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const problem = lastProblemGiven();
      // The point of a deviation: one weekend each is the same as none each.
      expect(problem.employees[0].carried_load.weekend).toBe(0);
      expect(problem.employees[1].carried_load.weekend).toBe(0);
    });

    it('counts a night shift as night history and not as weekend', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        // A Wednesday 22:00–06:00: night, not weekend.
        history: [{ user_id: 1, date: '2026-04-08', start_time: '22:00', end_time: '06:00' }],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const problem = lastProblemGiven();
      expect(problem.employees[0].carried_load.night).toBe(1);
      expect(problem.employees[0].carried_load.weekend).toBe(0);
    });

    it('counts a date once however many shifts it held', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        history: [
          { user_id: 1, date: '2026-04-04', start_time: '08:00', end_time: '12:00' },
          { user_id: 1, date: '2026-04-04', start_time: '13:00', end_time: '17:00' },
        ],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // The unit is what the person loses: two shifts on one Saturday cost one
      // Saturday, the same unit the in-period measure uses.
      expect(lastProblemGiven().employees[0].carried_load.weekend).toBe(1);
    });

    it('does not query history at all when there are no candidates', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { employees: [] });
      conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // The id list is interpolated, so an empty one would produce `IN ()` —
      // a syntax error rather than an empty result.
      expect(wasQueried(execute, 'history')).toBe(false);
    });
  });

  /**
   * Consecutive-period streak: a different property from carried equity
   * history above. Equity carries a cumulative deviation over a fixed date
   * window; this walks the predecessor CHAIN one period at a time and counts
   * how many ran consecutively, stopping at the first period that didn't
   * qualify, at an unpublished predecessor, or at the lookback cap.
   */
  describe('rotation history', () => {
    const twoEmployees = { employees: [EMPLOYEE_ROW, { ...EMPLOYEE_ROW, id: 2 }] };

    it('does not walk the chain at all when there is no predecessor', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, twoEmployees);
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      expect(wasQueried(execute, 'rotationPredecessorRow')).toBe(false);
      const problem = lastProblemGiven();
      expect(problem.employees[0].consecutive_category_periods).toEqual({ weekend: 0, night: 0 });
    });

    it('does not query the walk at all when there are no candidates', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { employees: [] });
      conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // Same reasoning as the equity horizon: an empty id list would produce
      // `IN ()`, a syntax error rather than an empty result.
      expect(wasQueried(execute, 'rotationPredecessorRow')).toBe(false);
    });

    it('stops the streak the first period the employee did not qualify', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        predecessor: [{ id: 77 }],
        rotationPredecessorRow: [
          { id: 77, department_id: 3, status: 'published', previous_schedule_id: null },
        ],
        rotationWorked: [], // nobody worked either category in the predecessor period
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const problem = lastProblemGiven();
      expect(problem.employees[0].consecutive_category_periods).toEqual({ weekend: 0, night: 0 });
      // The streak broke on the very first period walked, so the walk stops
      // there rather than paying for periods that can only be discarded.
      expect(
        execute.mock.calls.filter((c) =>
          String(c[0]).includes('rotation streak: shifts worked in this predecessor period')
        ).length
      ).toBe(1);
    });

    it('does not extend a streak past an unpublished predecessor', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        predecessor: [{ id: 77 }],
        rotationPredecessorRow: [
          { id: 77, department_id: 3, status: 'draft', previous_schedule_id: null },
        ],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      // A draft is not what happened; only published periods extend a streak.
      expect(wasQueried(execute, 'rotationWorked')).toBe(false);
      expect(lastProblemGiven().employees[0].consecutive_category_periods).toEqual({
        weekend: 0,
        night: 0,
      });
    });

    it('counts weekend and night streaks independently', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        predecessor: [{ id: 77 }],
        rotationPredecessorRow: [
          { id: 77, department_id: 3, status: 'published', previous_schedule_id: null },
        ],
        // A Wednesday night shift: night qualifies, weekend does not.
        rotationWorked: [{ user_id: 1, date: '2026-04-08', start_time: '22:00', end_time: '06:00' }],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      const problem = lastProblemGiven();
      // Employee 1's weekend streak breaks immediately (0); the night streak
      // keeps qualifying every period the mock repeats it for, so it climbs to
      // the lookback cap rather than running unbounded.
      expect(problem.employees[0].consecutive_category_periods.weekend).toBe(0);
      expect(problem.employees[0].consecutive_category_periods.night).toBe(6);
      expect(problem.employees[1].consecutive_category_periods).toEqual({ weekend: 0, night: 0 });
    });

    it('stops walking at the lookback cap rather than the department\'s full history', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, {
        ...twoEmployees,
        predecessor: [{ id: 77 }],
        rotationPredecessorRow: [
          { id: 77, department_id: 3, status: 'published', previous_schedule_id: null },
        ],
        // A qualifying weekend day, repeated identically for every period the
        // (mocked) chain resolves to.
        rotationWorked: [{ user_id: 1, date: '2026-04-04', start_time: '08:00', end_time: '16:00' }],
      });
      conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

      await new AutoScheduleService(pool).generate(1, 7);

      expect(lastProblemGiven().employees[0].consecutive_category_periods.weekend).toBe(6);
      // Exactly the cap's worth of predecessor reads, not one more.
      expect(
        execute.mock.calls.filter((c) => String(c[0]).includes('FROM schedules AS sc WHERE sc.id = ?')).length
      ).toBe(6);
    });
  });

  it('rolls back when an INSERT fails', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.execute.mockRejectedValue(new Error('insert failed'));

    await expect(new AutoScheduleService(pool).generate(1, 7)).rejects.toThrow(/insert failed/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('expands an unavailability date range into a per-day list per user', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      employees: [{ ...EMPLOYEE_ROW, id: 7 }],
      unavailability: [
        {
          user_id: 7,
          start_date: driverDate('2026-05-01'),
          end_date: driverDate('2026-05-03'),
        },
      ],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 2 }, null]);

    await new AutoScheduleService(pool).generate(1, 1);

    expect(lastProblemGiven().employees[0].unavailable_dates).toEqual([
      '2026-05-01',
      '2026-05-02',
      '2026-05-03',
    ]);
  });

  it('keeps a person absent for some hours off the shifts they overlap, not off the day', async () => {
    const { pool, conn, execute } = makePool();
    const morning = { user_id: 7, start_date: driverDate('2026-05-01'), end_date: driverDate('2026-05-01') };
    primeQueries(execute, {
      employees: [{ ...EMPLOYEE_ROW, id: 7 }],
      unavailability: [{ ...morning, shift_id: 10 }, { ...morning, shift_id: 11 }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 2 }, null]);

    await new AutoScheduleService(pool).generate(1, 1);

    expect(lastProblemGiven().employees[0]).toMatchObject({
      unavailable_dates: [],
      unavailable_shift_ids: ['10', '11'],
    });
  });

  it('feeds other-schedule assignments into the optimizer as busy time', async () => {
    // The ±14-day window query exists so the engines see cross-schedule
    // commitments; this pins the per-user grouping of those rows.
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      external: [
        { user_id: 1, date: '2026-05-01', start_time: '08:00', end_time: '16:00' },
        { user_id: 1, date: '2026-05-02', start_time: '08:00', end_time: '16:00' },
      ],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    await new AutoScheduleService(pool).generate(1, 7);

    expect(lastProblemGiven().employees[0].existing_assignments).toEqual([
      { date: '2026-05-01', start_time: '08:00', end_time: '16:00' },
      { date: '2026-05-02', start_time: '08:00', end_time: '16:00' },
    ]);
  });
});

describe('AutoScheduleService.generate — engine selection and fallback signalling', () => {
  const originalEngine = config.optimization.engine;

  // A valid default for the tests below that state no engine answer of their
  // own: one assignment to the default fixture's shift and person, from
  // either path. They used to inherit whatever the previous test left.
  beforeEach(() => {
    const one = [{ shiftId: '10', employeeId: '1' }];
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue(one),
      optimize: jest.fn().mockResolvedValue({ status: 'OPTIMAL', assignments: one }),
    }));
  });

  afterEach(() => {
    config.optimization.engine = originalEngine;
  });

  it('reports engine="or-tools", not degraded, when CP-SAT solves', async () => {
    config.optimization.engine = 'or-tools';
    const optimize = jest.fn().mockResolvedValue({
      status: 'OPTIMAL',
      assignments: [{ shiftId: '10', employeeId: '1' }],
    });
    const generateGreedySchedule = jest.fn();
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize,
      generateGreedySchedule,
    }));

    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(optimize).toHaveBeenCalled();
    expect(generateGreedySchedule).not.toHaveBeenCalled();
    expect(out.engine).toBe('or-tools');
    expect(out.degraded).toBe(false);
    expect(out.degradedReason).toBeUndefined();
  });

  it('reports a time-limited result as such, with everything it leaves short (#980)', async () => {
    config.optimization.engine = 'or-tools';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize: jest.fn().mockResolvedValue({
        status: 'FEASIBLE',
        optimalityGap: 0.25,
        assignments: [{ shiftId: '10', employeeId: '1' }],
      }),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [{ ...SHIFT_ROW, min_staff: 3, qualified_staff: 'Triage:3:1' }],
      employees: [EMPLOYEE_ROW, { ...EMPLOYEE_ROW, id: 2 }],
      // Employee 2 already works twelve hours that day elsewhere.
      external: [{ user_id: 2, date: '2026-05-01', start_time: '06:00', end_time: '18:00' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out).toMatchObject({
      engine: 'or-tools',
      degraded: false,
      solverStatus: 'FEASIBLE',
      optimalityGap: 0.25,
      coveragePercentage: 33,
      understaffedShifts: [{ shiftId: 10, missing: 2 }],
      qualifiedStaffShortfalls: [{ shiftId: 10, skill: 'Triage', level: 3, missing: 1 }],
      overCommittedEmployees: [{ userId: 2, rule: 'daily-hours', detail: expect.stringContaining('12h') }],
    });
  });

  it('counts a withheld assignment as an unfilled seat', async () => {
    const { pool, execute } = makePool();
    primeQueries(execute, {
      recheck: [{ user_id: 1, date: driverDate('2026-04-30'), start_time: '23:00', end_time: '07:00' }],
    });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.coveragePercentage).toBe(0);
    expect(out.understaffedShifts).toEqual([{ shiftId: 10, missing: 1 }]);
    warn.mockRestore();
  });

  it('withholds an assignment the person has already completed, leaving the seat unfilled', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, { seats: [{ id: 5, shift_id: 10, user_id: 1, status: 'completed' }] });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(conn.execute).not.toHaveBeenCalled();
    expect(out.assignmentsCreated).toBe(0);
    expect(out.coveragePercentage).toBe(0);
    expect(out.degradedReason).toContain('user 1 on shift 10 (ALREADY_ASSIGNED');
    warn.mockRestore();
  });

  it('signals a degraded greedy fallback when CP-SAT is unavailable', async () => {
    config.optimization.engine = 'or-tools';
    // optimize() runs its own greedy fallback internally and reports it.
    const optimize = jest.fn().mockResolvedValue({
      status: 'GREEDY_FALLBACK',
      assignments: [{ shiftId: '10', employeeId: '1' }],
      error: 'python3 not found',
    });
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize,
      generateGreedySchedule: jest.fn(),
    }));

    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.engine).toBe('greedy');
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toContain('python3 not found');
  });

  /**
   * End to end through the REAL optimize(), with only the child process faked:
   * the defect (#811) lived in the hand-off between the two — the solver
   * finished with MODEL_INVALID and no assignments, optimize() passed that
   * through, and this service reported an empty schedule as an or-tools
   * success. A mocked optimize() cannot catch that, because the mock decides
   * the very status whose handling is under test.
   */
  it('reports a degraded greedy schedule, not an empty or-tools one, when CP-SAT returns MODEL_INVALID', async () => {
    config.optimization.engine = 'or-tools';
    const { ScheduleOptimizer: RealOptimizer } = jest.requireActual(
      '../optimization/ScheduleOptimizerORTools'
    );
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => new RealOptimizer());
    (spawn as unknown as jest.Mock).mockImplementation(() => {
      const { EventEmitter } = jest.requireActual('events');
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = {
        write: jest.fn(),
        on: jest.fn(),
        end: jest.fn(() =>
          setImmediate(() => {
            // The shape schedule_optimizer.py really writes for this status.
            const output = { status: 'MODEL_INVALID', assignments: [], statistics: {} };
            proc.stdout.emit('data', Buffer.from(JSON.stringify(output)));
            proc.emit('close', 1);
          })
        ),
      };
      return proc;
    });

    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.engine).toBe('greedy');
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toContain('MODEL_INVALID');
    expect(out.assignmentsCreated).toBe(1);
  });

  // The same real hand-off for a successful solve: the script's snake_case
  // assignments must reach the INSERT as numeric ids. They were passed through
  // unmapped and every CP-SAT plan was persisted with NaN ids (#919).
  it('persists a CP-SAT result with the ids the solver returned', async () => {
    config.optimization.engine = 'or-tools';
    const { ScheduleOptimizer: RealOptimizer } = jest.requireActual(
      '../optimization/ScheduleOptimizerORTools'
    );
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => new RealOptimizer());
    (spawn as unknown as jest.Mock).mockImplementation(() => {
      const { EventEmitter } = jest.requireActual('events');
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = {
        write: jest.fn(),
        on: jest.fn(),
        end: jest.fn(() =>
          setImmediate(() => {
            const output = {
              status: 'OPTIMAL',
              objective_value: 0,
              solve_time_seconds: 0.01,
              assignments: [
                { employee_id: '1', shift_id: '10', date: '2026-03-02', start_time: '09:00', end_time: '17:00', hours: 8 },
              ],
              statistics: { is_optimal: true, total_assigned_shifts: 1 },
            };
            proc.stdout.emit('data', Buffer.from(JSON.stringify(output)));
            proc.emit('close', 0);
          })
        ),
      };
      return proc;
    });

    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.engine).toBe('or-tools');
    expect(out.degraded).toBe(false);
    expect(out.assignmentsCreated).toBe(1);
    const insert = conn.execute.mock.calls.find(([sql]: [string]) => /INSERT\s+IGNORE\s+INTO\s+shift_assignments|INSERT INTO shift_assignments/i.test(sql));
    expect(insert).toBeDefined();
    expect(insert![1]).toEqual([10, 1, 'pending', 7]);
  });

  it('uses the greedy draft engine directly (not degraded) when selected explicitly', async () => {
    config.optimization.engine = 'greedy';
    const optimize = jest.fn();
    const generateGreedySchedule = jest.fn().mockResolvedValue([{ shiftId: '10', employeeId: '1' }]);
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize,
      generateGreedySchedule,
    }));

    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(generateGreedySchedule).toHaveBeenCalled();
    expect(optimize).not.toHaveBeenCalled();
    expect(out.engine).toBe('greedy');
    expect(out.degraded).toBe(false);
  });

  /**
   * The diff is the deliverable, so both halves of it need covering — and the
   * broken half is the one that matters. A published assignment that
   * disappears is someone who was told they were working and now is not; a
   * re-solve must never do that silently.
   */
  it('reports commitments kept and broken, and warns about the broken ones', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      // Published: a draft keeps every held row as fixed work, so only a
      // published schedule's re-solve can break a commitment.
      schedule: [{ ...SCHEDULE_ROW, status: 'published' }],
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11, date: '2026-05-02' }],
      // Two published commitments; the optimizer below returns only the first.
      held: [
        { user_id: 1, shift_id: 10, is_pinned: 1 },
        { user_id: 1, shift_id: 11, is_pinned: 1 },
      ],
      proposal: [
        {
          id: 45,
          schedule_id: 1,
          proposed_by: 1,
          status: 'pending',
          engine: 'greedy',
          payload: JSON.stringify({ assignments: [], brokenCommitments: [], keptCommitments: 0, totalShifts: 2 }),
          decided_by: null,
          decision_reason: null,
          created_at: 't',
        },
      ],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1, insertId: 45 }, null]);

    // Both engine paths return the same single assignment, so this test does
    // not depend on which one the ambient OPTIMIZATION_ENGINE selects — the
    // subject is the diff, not engine selection.
    const kept = [
      {
        employeeId: '1',
        shiftId: '10',
        date: '2026-05-01',
        startTime: '08:00',
        endTime: '16:00',
        hours: 8,
      },
    ];
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue(kept),
      optimize: jest.fn().mockResolvedValue({
        status: 'OPTIMAL',
        assignments: kept,
        statistics: { isOptimal: true },
      }),
    }));

    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const result = await new AutoScheduleService(pool).generate(1, 1);

    expect(result.keptCommitments).toBe(1);
    expect(result.brokenCommitments).toEqual([{ userId: 1, shiftId: 11 }]);
    // Named in the log, not merely counted: the affected person is the point.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('affected users: 1'));
    warn.mockRestore();
  });

  /**
   * What a draft already holds is fixed work, not something the run may
   * ignore (#963): it used to be skipped by the solve and kept by INSERT
   * IGNORE, so a second generate stacked a second solution on the first.
   */
  it('plans a draft around its held rows and counts their commitments as kept', async () => {
    config.optimization.engine = 'greedy';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue([]),
      optimize: jest.fn(),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [{ ...SHIFT_ROW, min_staff: 2, max_staff: 3 }],
      held: [{ user_id: 1, shift_id: 10, is_pinned: 1 }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

    const result = await new AutoScheduleService(pool).generate(1, 7);

    const problem = lastProblemGiven();
    expect(problem.shifts[0]).toMatchObject({ min_staff: 1, max_staff: 2 });
    expect(problem.employees[0].existing_assignments).toEqual([
      { date: '2026-05-01', start_time: '08:00', end_time: '16:00' },
    ]);
    expect(problem.pinned_assignments).toEqual([]);
    expect(result.keptCommitments).toBe(1);
    expect(result.brokenCommitments).toEqual([]);
  });

  it('tells the engines which shifts a policy keeps each person off (#1204)', async () => {
    config.optimization.engine = 'greedy';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue([]),
      optimize: jest.fn(),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11 }],
      employees: [EMPLOYEE_ROW, { ...EMPLOYEE_ROW, id: 2 }],
      barred: [
        { user_id: 1, shift_id: 10 },
        { user_id: 1, shift_id: 11 },
      ],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

    await new AutoScheduleService(pool).generate(1, 7);

    const [barred, free] = lastProblemGiven().employees;
    expect(barred.barred_shift_ids).toEqual(['10', '11']);
    expect(free.barred_shift_ids).toBeUndefined();
  });

  it('tells the engines which shifts each person prefers (#1035)', async () => {
    config.optimization.engine = 'greedy';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue([]),
      optimize: jest.fn(),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      // The shift of the fixture is on a Friday, at 08:00.
      shiftPreferences: [{ userId: 1, weekday: 5, timeOfDay: 'morning', wish: 'preferred' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

    await new AutoScheduleService(pool).generate(1, 7);

    expect(lastProblemGiven().preferences).toEqual({
      '1': { employee_id: '1', preferred_shifts: ['10'], avoid_shifts: [] },
    });
  });

  /**
   * The safety check between solving and persisting (#963): an assignment
   * ComplianceEngine would refuse is withheld — never written — and the run
   * reports itself degraded, naming it, even when CP-SAT produced it.
   */
  it('withholds an assignment ComplianceEngine refuses and reports the run as degraded', async () => {
    config.optimization.engine = 'or-tools';
    const at = (shiftId: string, startTime: string, endTime: string) => ({
      employeeId: '1',
      shiftId,
      date: '2026-05-01',
      startTime,
      endTime,
      hours: 4,
    });
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn(),
      // Two hours between the two shifts, under the 8 h default.
      optimize: jest.fn().mockResolvedValue({
        status: 'OPTIMAL',
        assignments: [at('11', '18:00', '22:00'), at('10', '08:00', '16:00')],
      }),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11, start_time: '18:00', end_time: '22:00' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    // The earlier shift is kept and the later one withheld, whatever order
    // the engine listed them in.
    expect(conn.execute).toHaveBeenCalledTimes(1);
    expect(conn.execute.mock.calls[0][1]).toEqual([10, 1, 'pending', 7]);
    expect(out.engine).toBe('or-tools');
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toMatch(/Withheld 1 generated assignment\(s\).*user 1 on shift 11 \(MIN_REST_HOURS/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('user 1 on shift 11 (MIN_REST_HOURS'));
    warn.mockRestore();
  });

  it('keeps the fallback reason ahead of the withheld assignments when both apply', async () => {
    config.optimization.engine = 'or-tools';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn(),
      optimize: jest.fn().mockResolvedValue({
        status: 'GREEDY_FALLBACK',
        error: 'python3 not found',
        assignments: [
          { shiftId: '10', employeeId: '1' },
          { shiftId: '11', employeeId: '1' },
        ],
      }),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11, start_time: '18:00', end_time: '22:00' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.engine).toBe('greedy');
    expect(out.degradedReason).toMatch(/^python3 not found; Withheld 1 generated assignment\(s\)/);
    warn.mockRestore();
  });

  /**
   * The check must not trust the loader: a row the problem never saw — the
   * shape of #963 — is still read by the check's own query, and the
   * assignment it conflicts with is withheld and counted by rule.
   */
  it('withholds against work the loader missed, and counts it on the metric', async () => {
    config.optimization.engine = 'or-tools';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn(),
      optimize: jest.fn().mockResolvedValue({ status: 'OPTIMAL', assignments: [{ shiftId: '10', employeeId: '1' }] }),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      external: [],
      // The night before shift 10 (08:00 on 2026-05-01): 1 h of rest.
      recheck: [{ user_id: 1, date: driverDate('2026-04-30'), start_time: '23:00', end_time: '07:00' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const withheldRestCount = async (): Promise<number> => {
      const metric = await registry.getSingleMetric('optimization_withheld_assignments_total')!.get();
      return metric.values.find((v) => v.labels.rule === 'MIN_REST_HOURS')?.value ?? 0;
    };
    const before = await withheldRestCount();

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(conn.execute).not.toHaveBeenCalled();
    expect(lastProblemGiven().employees[0].existing_assignments).toEqual([]);
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toContain('user 1 on shift 10 (MIN_REST_HOURS');
    expect(await withheldRestCount()).toBe(before + 1);
    warn.mockRestore();
  });

  it('names at most twenty withheld assignments in the warning, with the total', async () => {
    config.optimization.engine = 'greedy';
    const shifts = Array.from({ length: 22 }, (_, i) => ({ ...SHIFT_ROW, id: 100 + i }));
    // Twenty-two 8 h shifts under a 1 h week: every one is withheld.
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest
        .fn()
        .mockResolvedValue(shifts.map((s) => ({ shiftId: String(s.id), employeeId: '1' }))),
      optimize: jest.fn(),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, { shifts, settings: [{ key: 'max_hours_per_week', value: '1' }] });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    await new AutoScheduleService(pool).generate(1, 7);

    const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('do not fit'))!;
    expect(line).toContain('produced 22 assignment(s)');
    expect(line).toContain('; and 2 more');
    warn.mockRestore();
  });

  it('fails the run, writing nothing, when the engine returns a shift it was never given', async () => {
    config.optimization.engine = 'greedy';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue([{ shiftId: '999', employeeId: '1' }]),
      optimize: jest.fn().mockResolvedValue({ status: 'OPTIMAL', assignments: [{ shiftId: '999', employeeId: '1' }] }),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    await expect(new AutoScheduleService(pool).generate(1, 7)).rejects.toThrow(OptimizationFailedError);
    expect(conn.execute).not.toHaveBeenCalled();
    error.mockRestore();
  });

  // #1222: the plan was made for a draft; a published schedule changes by proposal only.
  it('writes nothing when the schedule was published while it was being generated', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute, { schedule: [{ ...SCHEDULE_ROW, status: 'draft' }] });
    const answer = execute.getMockImplementation()!;
    execute.mockImplementation(async (sql: string, params: unknown[]) =>
      sql.includes('FOR SHARE') ? [[{ status: 'published' }], null] : answer(sql, params)
    );

    await expect(new AutoScheduleService(pool).generate(1, 7)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('generate it again'),
    });
    expect(conn.execute).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('answers 409 to a second run while the schedule is already being generated', async () => {
    const { pool, conn, execute } = makePool();
    primeQueries(execute);
    conn.query.mockResolvedValueOnce([[{ acquired: 0 }], null]);

    await expect(new AutoScheduleService(pool).generate(1, 7)).rejects.toMatchObject({ status: 409 });
    expect(execute).not.toHaveBeenCalled();
    expect(conn.query).toHaveBeenCalledWith(expect.stringContaining('GET_LOCK'), ['schedule-generate-1']);
  });

  it("reports a re-run draft's coverage including the rows it already held", async () => {
    config.optimization.engine = 'greedy';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      generateGreedySchedule: jest.fn().mockResolvedValue([{ shiftId: '11', employeeId: '1' }]),
      optimize: jest.fn().mockResolvedValue({ status: 'OPTIMAL', assignments: [{ shiftId: '11', employeeId: '1' }] }),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [SHIFT_ROW, { ...SHIFT_ROW, id: 11, date: '2026-05-03' }],
      held: [{ user_id: 1, shift_id: 10, is_pinned: 0 }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    const out = await new AutoScheduleService(pool).generate(1, 7);

    expect(out.assignmentsCreated).toBe(1);
    expect(out.coveragePercentage).toBe(100);
  });

  it('ignores malformed skill and qualification lists from the database', async () => {
    // GROUP_CONCAT emits an empty segment when a nullable column is NULL, so
    // rows that state no requirement arrive as "name:" or "name::". Those must
    // be skipped rather than parsed as level 0, which would silently
    // disqualify everyone.
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [
        { ...SHIFT_ROW, skill_names: 'Triage', skill_levels: 'Triage:', qualified_staff: 'Triage::' },
      ],
      employees: [{ ...EMPLOYEE_ROW, skill_names: 'Triage', skill_levels: 'Triage:' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

    await new AutoScheduleService(pool).generate(1, 1);

    const problem = lastProblemGiven();
    expect(problem.shifts[0].required_skill_levels).toEqual({});
    expect(problem.shifts[0].qualified_staff).toEqual({});
    expect(problem.employees[0].skill_levels).toEqual({});
  });

  it('carries well-formed skill levels and qualification requirements through', async () => {
    // The counterpart of the malformed case: the parsers must still populate
    // when the columns ARE set, or the previous test would pass against a
    // parser that simply returned nothing.
    const { pool, conn, execute } = makePool();
    primeQueries(execute, {
      shifts: [
        {
          ...SHIFT_ROW,
          skill_names: 'Triage',
          skill_levels: 'Triage:3',
          qualified_staff: 'Triage:5:1',
        },
      ],
      employees: [{ ...EMPLOYEE_ROW, skill_names: 'Triage', skill_levels: 'Triage:4' }],
    });
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

    await new AutoScheduleService(pool).generate(1, 1);

    const problem = lastProblemGiven();
    expect(problem.shifts[0].required_skill_levels).toEqual({ Triage: 3 });
    expect(problem.shifts[0].qualified_staff).toEqual({ Triage: { level: 5, count: 1 } });
    expect(problem.employees[0].skill_levels).toEqual({ Triage: 4 });
  });

  /**
   * `hourly_rate` steers the solver's search only — it must reach the
   * problem handed to the optimizer (so the objective can use it), but must
   * never reach anything an unprivileged caller can read: the method's own
   * return value, which is what routes actually send back as the HTTP
   * response.
   */
  describe('hourly_rate: internal to the solver, never returned to the caller', () => {
    it('carries the rate into the problem given to the optimizer', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { employees: [{ ...EMPLOYEE_ROW, hourly_rate: '15.50' }] });
      conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

      await new AutoScheduleService(pool).generate(1, 1);

      // DECIMAL columns arrive from mysql2 as strings; the service must
      // convert, not forward the raw string as if it were the number.
      expect(lastProblemGiven().employees[0].hourly_rate).toBe(15.5);
    });

    it('omits the field rather than inventing zero when the column is null', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { employees: [{ ...EMPLOYEE_ROW, hourly_rate: null }] });
      conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

      await new AutoScheduleService(pool).generate(1, 1);

      expect(lastProblemGiven().employees[0].hourly_rate).toBeUndefined();
    });

    it('never appears anywhere in what generate() returns to its caller', async () => {
      const { pool, conn, execute } = makePool();
      primeQueries(execute, { employees: [{ ...EMPLOYEE_ROW, hourly_rate: '99.00' }] });
      conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);

      const result = await new AutoScheduleService(pool).generate(1, 1);

      expect(JSON.stringify(result)).not.toContain('99');
      expect(result).not.toHaveProperty('hourly_rate');
    });
  });
});

/**
 * When NO engine produced a schedule, the run must fail — never turn the
 * empty result into a plan (#858).
 *
 * optimize() returns ERROR with zero assignments when the greedy fallback
 * itself throws. On a published schedule that became a replan proposal
 * breaking every commitment, and on a draft an "OK" run that wrote nothing:
 * the harm #811 closed for solver statuses, through another door.
 */
describe('AutoScheduleService.generate — when no engine produces a schedule (#858)', () => {
  const originalEngine = config.optimization.engine;
  const published = { schedule: [{ ...SCHEDULE_ROW, status: 'published' }] };

  afterEach(() => {
    config.optimization.engine = originalEngine;
  });

  it.each([
    ['a published schedule', published],
    ['a draft', {}],
  ])('fails with a typed error and writes nothing for %s when optimize() reports ERROR', async (_label, fixtures) => {
    config.optimization.engine = 'or-tools';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize: jest.fn().mockResolvedValue({ status: 'ERROR', assignments: [], error: 'greedy blew up' }),
      generateGreedySchedule: jest.fn(),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, fixtures);

    const run = new AutoScheduleService(pool).generate(1, 7);

    await expect(run).rejects.toBeInstanceOf(OptimizationFailedError);
    await expect(run).rejects.toMatchObject({ code: 'OPTIMIZATION_FAILED' });
    // Neither a proposal (its own transaction) nor an INSERT was attempted.
    expect(conn.execute).not.toHaveBeenCalled();
  });

  it('fails with a typed error and writes nothing when the explicit greedy engine throws', async () => {
    config.optimization.engine = 'greedy';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize: jest.fn(),
      generateGreedySchedule: jest.fn().mockRejectedValue(new Error('greedy blew up')),
    }));
    const { pool, conn, execute } = makePool();
    primeQueries(execute, published);

    await expect(new AutoScheduleService(pool).generate(1, 7)).rejects.toBeInstanceOf(OptimizationFailedError);
    expect(conn.execute).not.toHaveBeenCalled();
  });

  it('logs the internal reason without handing it to the planner', async () => {
    config.optimization.engine = 'or-tools';
    (ScheduleOptimizer as jest.Mock).mockImplementation(() => ({
      optimize: jest.fn().mockResolvedValue({ status: 'ERROR', assignments: [], error: 'TypeError at greedy.ts:42' }),
      generateGreedySchedule: jest.fn(),
    }));
    const errorLog = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const { pool, execute } = makePool();
    primeQueries(execute, published);

    const error = await new AutoScheduleService(pool).generate(1, 7).catch((e: Error) => e);

    expect(error).toBeInstanceOf(OptimizationFailedError);
    expect((error as Error).message).not.toContain('greedy.ts');
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('TypeError at greedy.ts:42'));
  });
});
