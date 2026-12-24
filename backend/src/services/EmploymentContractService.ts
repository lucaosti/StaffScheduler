/**
 * Employment contracts: the working-time limits the optimizer enforces, as a
 * shared entity with a validity period.
 *
 * WHY THIS EXISTS. Every limit lived on `user_preferences` — a table whose
 * name asserts its contents are preferences, which is how an employee came to
 * be able to raise their own legal maximums (#472). Beyond the authorization
 * hole, three modelling problems: a contract could not be expressed (each
 * person's limits were retyped and drifted independently), limits had no
 * validity period (moving to part-time overwrote the value, so last month's
 * schedule appeared to violate a limit that did not apply then), and the daily
 * cap was not stored at all — the engines invented `max(8, weekly/5)`, a
 * formula appearing in no contract and no documentation as a decision, yet
 * enforced as a hard constraint against real people.
 *
 * WHY THE PERIOD RESOLVER TAKES THE MOST RESTRICTIVE LIMITS. A schedule spans
 * weeks, so a contract change can fall inside it. Three options were weighed:
 *
 *   - resolve per shift date. Most precise, and wrong to build first: it makes
 *     limits vary per shift, which reshapes the problem format both engines and
 *     the canonical validator agree on, for a case that is uncommon.
 *   - take the contract in force on the schedule's start date. Simple, and
 *     unsafe: someone moving to part-time mid-period would be scheduled all
 *     period under their old full-time limits.
 *   - take the most restrictive value in force at any point in the period,
 *     which is what this does. It can under-schedule someone whose limits rose
 *     mid-period, which is conservative in the direction that matters — it
 *     never produces a schedule breaching a limit that applied while it ran.
 *
 * The conservative choice is stated here rather than left implicit because it
 * is a real trade-off, and per-shift resolution remains the eventual answer.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { NotFoundError, ValidationError } from '../errors';
import { logger } from '../config/logger';
import { DateUtils } from '../utils';
import type { SqlParam } from '../types';
import { inClause } from '../utils/sql';

/** The limits a contract may bound. `null` means "this contract does not constrain it". */
export interface ContractLimits {
  maxHoursPerWeek: number | null;
  minHoursPerWeek: number | null;
  maxHoursPerDay: number | null;
  maxConsecutiveDays: number | null;
  minHoursBetweenShifts: number | null;
  /** Consecutive days off guaranteed at least once per rolling 7-day window. */
  minConsecutiveDaysOff: number | null;
  /**
   * Minimum total days off per 7-day reference period, independent of how
   * they're distributed. A rate, not an absolute count — prorated against
   * whatever period a schedule actually spans.
   */
  minDaysOffPerPeriod: number | null;
}

export interface EmploymentContract extends ContractLimits {
  id: number;
  name: string;
  description: string | null;
  isActive: boolean;
}

export interface ContractAssignment {
  id: number;
  userId: number;
  contractId: number;
  contractName: string;
  effectiveFrom: string;
  effectiveTo: string | null;
}

const mapContract = (row: RowDataPacket): EmploymentContract => ({
  id: row.id as number,
  name: row.name as string,
  description: (row.description as string | null) ?? null,
  isActive: Boolean(row.is_active),
  maxHoursPerWeek: (row.max_hours_per_week as number | null) ?? null,
  minHoursPerWeek: (row.min_hours_per_week as number | null) ?? null,
  maxHoursPerDay: (row.max_hours_per_day as number | null) ?? null,
  maxConsecutiveDays: (row.max_consecutive_days as number | null) ?? null,
  minHoursBetweenShifts: (row.min_hours_between_shifts as number | null) ?? null,
  minConsecutiveDaysOff: (row.min_consecutive_days_off as number | null) ?? null,
  minDaysOffPerPeriod: (row.min_days_off_per_period as number | null) ?? null,
});

/**
 * The tighter of two bounds, treating `null` as "unconstrained".
 *
 * `null` must lose to any number: a contract that does not mention a limit
 * cannot loosen one that another contract in the same period does mention.
 */
const tighter = (a: number | null, b: number | null): number | null => {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
};

/** For a lower bound, the tighter direction is the larger value. */
const tighterLowerBound = (a: number | null, b: number | null): number | null => {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
};

export class EmploymentContractService {
  constructor(private pool: Pool | PoolConnection) {}

  async list(): Promise<EmploymentContract[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT * FROM employment_contracts ORDER BY name'
    );
    return rows.map(mapContract);
  }

  async getById(id: number): Promise<EmploymentContract> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT * FROM employment_contracts WHERE id = ?',
      [id]
    );
    if (rows.length === 0) throw new NotFoundError('Employment contract not found');
    return mapContract(rows[0]);
  }

  async create(input: { name: string; description?: string | null } & Partial<ContractLimits>): Promise<EmploymentContract> {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO employment_contracts
         (name, description, max_hours_per_week, min_hours_per_week,
          max_hours_per_day, max_consecutive_days, min_hours_between_shifts,
          min_consecutive_days_off, min_days_off_per_period)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.name,
        input.description ?? null,
        input.maxHoursPerWeek ?? null,
        input.minHoursPerWeek ?? null,
        input.maxHoursPerDay ?? null,
        input.maxConsecutiveDays ?? null,
        input.minHoursBetweenShifts ?? null,
        input.minConsecutiveDaysOff ?? null,
        input.minDaysOffPerPeriod ?? null,
      ]
    );
    logger.info(`Employment contract created: ${input.name}`);
    return this.getById(res.insertId);
  }

  async update(id: number, patch: Partial<ContractLimits & { name: string; description: string | null; isActive: boolean }>): Promise<EmploymentContract> {
    const current = await this.getById(id);
    await this.pool.execute<ResultSetHeader>(
      `UPDATE employment_contracts
          SET name = ?, description = ?, is_active = ?,
              max_hours_per_week = ?, min_hours_per_week = ?, max_hours_per_day = ?,
              max_consecutive_days = ?, min_hours_between_shifts = ?,
              min_consecutive_days_off = ?, min_days_off_per_period = ?
        WHERE id = ?`,
      [
        patch.name ?? current.name,
        patch.description !== undefined ? patch.description : current.description,
        patch.isActive ?? current.isActive,
        patch.maxHoursPerWeek !== undefined ? patch.maxHoursPerWeek : current.maxHoursPerWeek,
        patch.minHoursPerWeek !== undefined ? patch.minHoursPerWeek : current.minHoursPerWeek,
        patch.maxHoursPerDay !== undefined ? patch.maxHoursPerDay : current.maxHoursPerDay,
        patch.maxConsecutiveDays !== undefined ? patch.maxConsecutiveDays : current.maxConsecutiveDays,
        patch.minHoursBetweenShifts !== undefined ? patch.minHoursBetweenShifts : current.minHoursBetweenShifts,
        patch.minConsecutiveDaysOff !== undefined ? patch.minConsecutiveDaysOff : current.minConsecutiveDaysOff,
        patch.minDaysOffPerPeriod !== undefined ? patch.minDaysOffPerPeriod : current.minDaysOffPerPeriod,
        id,
      ]
    );
    return this.getById(id);
  }

  /** Contract assignments for a user, newest first. */
  async assignmentsForUser(userId: number): Promise<ContractAssignment[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT uec.id, uec.user_id, uec.contract_id, c.name AS contract_name,
              uec.effective_from, uec.effective_to
         FROM user_employment_contracts uec
         JOIN employment_contracts c ON c.id = uec.contract_id
        WHERE uec.user_id = ?
        ORDER BY uec.effective_from DESC`,
      [userId]
    );
    return rows.map((r) => ({
      id: r.id as number,
      userId: r.user_id as number,
      contractId: r.contract_id as number,
      contractName: r.contract_name as string,
      // mysql2 materializes a DATE column as a `Date`, so `String(...)` gives
      // "Sat Jan 01 2033 ..." and slicing it yields "Sat Jan 01". The same trap
      // that produced `Invalid time value` in conflict detection; DateUtils
      // exists for exactly this, and reads LOCAL components rather than
      // `toISOString()`, which rolls back a day in any positive UTC offset.
      effectiveFrom: DateUtils.toDateString(r.effective_from),
      effectiveTo: r.effective_to === null ? null : DateUtils.toDateString(r.effective_to),
    }));
  }

  /**
   * Assigns a contract to a user for a period.
   *
   * Overlap is rejected rather than silently allowed: two contracts in force
   * at once has no defined meaning, and the resolver below would quietly pick
   * the intersection of both — an answer nobody asked for. MySQL has no
   * exclusion constraint, so the check is here.
   */
  async assign(input: {
    userId: number;
    contractId: number;
    effectiveFrom: string;
    effectiveTo?: string | null;
  }): Promise<ContractAssignment> {
    const effectiveTo = input.effectiveTo ?? null;
    if (effectiveTo !== null && effectiveTo < input.effectiveFrom) {
      throw new ValidationError('effectiveTo must not be before effectiveFrom');
    }

    // Half-open comparison against an open-ended end: `effective_to IS NULL`
    // means "still in force", so it overlaps anything starting after it.
    const [clash] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM user_employment_contracts
        WHERE user_id = ?
          AND effective_from <= COALESCE(?, '9999-12-31')
          AND COALESCE(effective_to, '9999-12-31') >= ?
        LIMIT 1`,
      [input.userId, effectiveTo, input.effectiveFrom]
    );
    if (clash.length > 0) {
      throw new ValidationError(
        'This period overlaps an existing contract assignment for the user'
      );
    }

    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from, effective_to)
       VALUES (?, ?, ?, ?)`,
      [input.userId, input.contractId, input.effectiveFrom, effectiveTo]
    );
    logger.info(`Contract ${input.contractId} assigned to user ${input.userId}`);
    const all = await this.assignmentsForUser(input.userId);
    const created = all.find((a) => a.id === res.insertId);
    if (!created) throw new Error('Failed to retrieve contract assignment after insert');
    return created;
  }

  /**
   * The limits to enforce for each user over a scheduling period, and which
   * users' contracts cover the WHOLE period.
   *
   * `limits` holds the tightest bound in force at any point in
   * `[startDate, endDate]` — see the module note for why conservative rather
   * than per-shift. Users with no contract are absent from it; callers apply
   * their own defaults, which keeps this answer honest (no contract is not the
   * same as a contract with no limits).
   *
   * WHY COVERAGE IS RETURNED. The tightest value among contracts says nothing
   * about the days NO contract covers. An 8 h-rest contract ending on the 15th
   * of a month-long schedule used to set the rest for the whole month, so the
   * 20th — governed by an 11 h organization policy — got a 9 h turnaround that
   * ComplianceEngine then flagged. A caller holding the organization's limits
   * needs to know when they also apply for part of the period, and only this
   * query has the dates to tell it.
   */
  async resolveForPeriod(
    userIds: number[],
    startDate: string,
    endDate: string
  ): Promise<{ limits: Map<number, ContractLimits>; fullyCovered: Set<number> }> {
    const resolved = new Map<number, ContractLimits>();
    const fullyCovered = new Set<number>();
    if (userIds.length === 0) return { limits: resolved, fullyCovered };

    // Inlined only after being coerced to integers — these are ids from the
    // caller's own query, and an IN list cannot be a single bound parameter.
    const ids = userIds.map((id) => Number(id)).filter(Number.isInteger);
    if (ids.length === 0) return { limits: resolved, fullyCovered };

    const params: SqlParam[] = [endDate, startDate];
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT uec.user_id, uec.effective_from AS assignment_from, uec.effective_to AS assignment_to, c.*
         FROM user_employment_contracts uec
         JOIN employment_contracts c ON c.id = uec.contract_id
        WHERE uec.user_id IN (${inClause(ids)})
          AND c.is_active = 1
          AND uec.effective_from <= ?
          AND COALESCE(uec.effective_to, '9999-12-31') >= ?`,
      params
    );

    for (const row of rows) {
      const userId = row.user_id as number;
      const contract = mapContract(row);
      const current = resolved.get(userId);
      resolved.set(
        userId,
        current === undefined
          ? {
              maxHoursPerWeek: contract.maxHoursPerWeek,
              minHoursPerWeek: contract.minHoursPerWeek,
              maxHoursPerDay: contract.maxHoursPerDay,
              maxConsecutiveDays: contract.maxConsecutiveDays,
              minHoursBetweenShifts: contract.minHoursBetweenShifts,
              minConsecutiveDaysOff: contract.minConsecutiveDaysOff,
              minDaysOffPerPeriod: contract.minDaysOffPerPeriod,
            }
          : {
              maxHoursPerWeek: tighter(current.maxHoursPerWeek, contract.maxHoursPerWeek),
              // A MINIMUM is tightened by raising it, not lowering it.
              minHoursPerWeek: tighterLowerBound(current.minHoursPerWeek, contract.minHoursPerWeek),
              maxHoursPerDay: tighter(current.maxHoursPerDay, contract.maxHoursPerDay),
              maxConsecutiveDays: tighter(current.maxConsecutiveDays, contract.maxConsecutiveDays),
              // Minimum rest is likewise tightened by raising it.
              minHoursBetweenShifts: tighterLowerBound(
                current.minHoursBetweenShifts,
                contract.minHoursBetweenShifts
              ),
              // Also a lower bound: more required rest is the tighter contract.
              minConsecutiveDaysOff: tighterLowerBound(
                current.minConsecutiveDaysOff,
                contract.minConsecutiveDaysOff
              ),
              // Also a lower bound: more required days off is the tighter contract.
              minDaysOffPerPeriod: tighterLowerBound(
                current.minDaysOffPerPeriod,
                contract.minDaysOffPerPeriod
              ),
            }
      );
    }

    const spans = new Map<number, Array<[string, string]>>();
    for (const row of rows) {
      const userId = row.user_id as number;
      // An absent end is "still in force"; an absent start cannot come from
      // the table (NOT NULL) and is read as "from before the period".
      const from = row.assignment_from ? DateUtils.toDateString(row.assignment_from as Date | string) : startDate;
      const to = row.assignment_to ? DateUtils.toDateString(row.assignment_to as Date | string) : '9999-12-31';
      spans.set(userId, [...(spans.get(userId) ?? []), [from, to]]);
    }
    for (const [userId, list] of spans) {
      if (coversPeriod(list, startDate, endDate)) fullyCovered.add(userId);
    }

    return { limits: resolved, fullyCovered };
  }
}

/** The day after a `YYYY-MM-DD` date. */
const nextDay = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** Whether the inclusive date spans, together, cover every day of `[start, end]`. */
const coversPeriod = (spans: Array<[string, string]>, start: string, end: string): boolean => {
  let uncovered = start; // first day not yet known to be covered
  for (const [from, to] of [...spans].sort(([a], [b]) => a.localeCompare(b))) {
    if (from > uncovered) return false; // a gap before this span
    // Compared before stepping, so an open end (9999-12-31) never needs a
    // next day computed.
    if (to >= end) return true;
    if (to >= uncovered) uncovered = nextDay(to);
  }
  return false;
};
