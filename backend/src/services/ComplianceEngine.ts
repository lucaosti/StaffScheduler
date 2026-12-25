/**
 * Compliance hours engine (F19).
 *
 * Pure functions that decide whether scheduling a candidate shift for a user
 * violates configurable working-time rules. The engine is intentionally
 * IO-free so it can be exercised unit-by-unit without a database; what it
 * needs is read by its caller, `findUnplaceable` in placement.ts.
 *
 * Rules covered today:
 *   - Maximum consecutive working days.
 *   - Minimum rest between shifts (hours).
 *   - Maximum hours in a rolling 7-day window anchored on the candidate shift.
 *   - Maximum hours in one day, when the contract states them.
 *   - Maximum average of weekly hours, over any window that contains the shift.
 *
 * Adding a rule means:
 *   1. Implement a new pure function `<rule>(input): ComplianceViolation | null`.
 *   2. Call it from `checkCompliance`.
 *   3. Add a test covering pass / fail / boundary.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { logger } from '../config/logger';
import type { WorkingTimeLimits } from './WorkingTimeLimitsService';
import { averageHoursBreach, dayLoad, type AverageHoursLimit } from '../optimization/averageHours';
import {
  DAY_MS,
  dateToMs,
  exceedsHours,
  formatHours,
  shiftBoundsMs,
  shiftMinutes,
  type ShiftTimes,
} from '../optimization/shiftTime';

/** A shift represented in the form the engine needs (no DB-row fields). */
export interface CandidateShift {
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** `HH:mm` or `HH:mm:ss`. */
  startTime: string;
  /** `HH:mm` or `HH:mm:ss`. End time may be on the next day for overnight shifts. */
  endTime: string;
  /** Unpaid break inside the shift. */
  breakMinutes?: number;
}

/** A user's existing assignment as far as the engine cares. */
export interface ExistingAssignment extends CandidateShift {
  /** Unique id, used only to deduplicate when re-evaluating an update. */
  id: number;
}

interface ComplianceInput {
  /** The shift the user is being asked to take. */
  candidate: CandidateShift;
  /** Active assignments the user already has. */
  existing: ExistingAssignment[];
  /** Resolved thresholds (see WorkingTimeLimitsService). */
  policy: WorkingTimeLimits;
  /**
   * The policy's limits on average hours, each with the minutes that count on
   * every date without the candidate. Apart from `existing`, which reaches only
   * as far as the other rules need.
   */
  averages?: Array<AverageHoursLimit & { counted: Record<string, number> }>;
}

type ComplianceCode =
  | 'MAX_CONSECUTIVE_DAYS'
  | 'MIN_REST_HOURS'
  | 'MAX_WEEKLY_HOURS'
  | 'MAX_DAILY_HOURS'
  | 'MAX_AVERAGE_HOURS';

export interface ComplianceViolation {
  code: ComplianceCode;
  message: string;
  /** Numbers used to render the violation in the UI. */
  details: Record<string, number | string>;
}

type ComplianceResult =
  | { ok: true; violations: [] }
  | { ok: false; violations: ComplianceViolation[] };

/* ------------------------------------------------------------------ */
/* Date helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * Overnight-aware shift-bounds/duration arithmetic is NOT reimplemented here.
 * `optimization/shiftTime.ts` is the canonical module for it — its own header
 * documents two production defects that came from independent copies of
 * exactly this rule, which is why this engine adapts to that module's
 * `ShiftTimes` shape (`start_time`/`end_time`) rather than keeping its own.
 * `CandidateShift`'s public field names (`startTime`/`endTime`) are unchanged
 * — this engine has its own callers — so only this adapter is new.
 */
const toShiftTimes = (s: CandidateShift): ShiftTimes => ({
  date: s.date,
  start_time: s.startTime,
  end_time: s.endTime,
  break_minutes: s.breakMinutes,
});

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const dayDiff = (a: string, b: string): number => Math.round((dateToMs(a) - dateToMs(b)) / DAY_MS);

const addIsoDays = (date: string, days: number): string => isoDay(dateToMs(date) + days * DAY_MS);

/* ------------------------------------------------------------------ */
/* Individual rules                                                    */
/* ------------------------------------------------------------------ */

const checkMaxConsecutiveDays = (input: ComplianceInput): ComplianceViolation | null => {
  const { candidate, existing, policy } = input;
  const days = new Set<string>([candidate.date, ...existing.map((s) => s.date)]);
  const sorted = Array.from(days).sort();

  // Walk through consecutive day groups; the longest run that contains the
  // candidate date is what matters.
  let longestRunContainingCandidate = 1;
  let currentRunStart = sorted[0];
  let currentRunLength = 1;
  for (let i = 1; i < sorted.length; i++) {
    const diff = dayDiff(sorted[i], sorted[i - 1]);
    if (diff === 1) {
      currentRunLength++;
    } else {
      currentRunStart = sorted[i];
      currentRunLength = 1;
    }
    // Snapshot the run that contains the candidate.
    const runEnd = sorted[i];
    if (
      candidate.date >= currentRunStart &&
      candidate.date <= runEnd &&
      currentRunLength > longestRunContainingCandidate
    ) {
      longestRunContainingCandidate = currentRunLength;
    }
  }

  if (longestRunContainingCandidate > policy.maxConsecutiveDays) {
    return {
      code: 'MAX_CONSECUTIVE_DAYS',
      message: `Assignment would result in ${longestRunContainingCandidate} consecutive working days, exceeding the maximum of ${policy.maxConsecutiveDays}.`,
      details: {
        consecutiveDays: longestRunContainingCandidate,
        limit: policy.maxConsecutiveDays,
      },
    };
  }

  return null;
};

const checkMinRest = (input: ComplianceInput): ComplianceViolation | null => {
  const { candidate, existing, policy } = input;
  const [candStart, candEnd] = shiftBoundsMs(toShiftTimes(candidate));
  let shortest = { restHours: Infinity, date: '' };

  for (const other of existing) {
    const [otherStart, otherEnd] = shiftBoundsMs(toShiftTimes(other));

    // If candidate ends before `other` starts, rest is otherStart - candEnd.
    // If other ends before candidate starts, rest is candStart - otherEnd.
    let restHours: number;
    if (candEnd <= otherStart) {
      restHours = (otherStart - candEnd) / 3_600_000;
    } else if (otherEnd <= candStart) {
      restHours = (candStart - otherEnd) / 3_600_000;
    } else {
      // Overlap is a different kind of conflict and is handled by the existing
      // assignment-conflict check upstream; the compliance engine doesn't
      // double-flag it.
      continue;
    }

    if (restHours < shortest.restHours) shortest = { restHours, date: other.date };
  }

  if (shortest.restHours >= policy.minRestHoursBetweenShifts) return null;
  return {
    code: 'MIN_REST_HOURS',
    message: `Only ${shortest.restHours.toFixed(1)}h of rest with another shift on ${shortest.date}; ${policy.minRestHoursBetweenShifts}h required.`,
    details: {
      restHours: Number(shortest.restHours.toFixed(2)),
      limit: policy.minRestHoursBetweenShifts,
      conflictingDate: shortest.date,
    },
  };
};

const checkMaxWeeklyHours = (input: ComplianceInput): ComplianceViolation | null => {
  const { candidate, existing, policy } = input;

  // Exact minutes, not shiftHours: hours rounded to a tenth per shift drift
  // when summed — three 2h40 shifts are exactly 8 h but read as 8.1 h — and
  // the validator and both engines count minutes, so a manual assignment was
  // judged differently from the same assignment made by auto-scheduling
  // (#922). See shiftMinutes.
  const all = [
    { date: candidate.date, minutes: shiftMinutes(toShiftTimes(candidate)) },
    ...existing.map((s) => ({ date: s.date, minutes: shiftMinutes(toShiftTimes(s)) })),
  ];

  // "No more than maxHoursPerWeek in any 7-day window" means checking every
  // 7-day window that could contain the candidate's *day*, not one fixed
  // span, and windows are calendar-day boundaries, not exact timestamps — an
  // overnight shift starting at 23:00 must still be grouped with same-day
  // morning shifts, not excluded by a few hours of clock time. A single
  // window anchored ±6 days from the candidate covers 13 days, not 7, and
  // over-counts hours from shifts a week or more apart — flagging perfectly
  // normal, spread-out schedules as violations. Instead, slide a true 7-day
  // window (by calendar day) across every offset that still contains the
  // candidate's day and take the worst one.
  let worstTotalMinutes = 0;
  let worstWindowStart = candidate.date;
  for (let offsetDays = -6; offsetDays <= 0; offsetDays++) {
    const total = all
      .filter((s) => {
        const diff = dayDiff(s.date, candidate.date);
        return diff >= offsetDays && diff <= offsetDays + 6;
      })
      .reduce((sum, s) => sum + s.minutes, 0);
    if (total > worstTotalMinutes) {
      worstTotalMinutes = total;
      worstWindowStart = addIsoDays(candidate.date, offsetDays);
    }
  }

  if (exceedsHours(worstTotalMinutes, policy.maxHoursPerWeek)) {
    return {
      code: 'MAX_WEEKLY_HOURS',
      message: `Assignment would result in ${formatHours(worstTotalMinutes)}h in a rolling 7-day window, exceeding the maximum of ${policy.maxHoursPerWeek}h.`,
      details: {
        totalHours: Number((worstTotalMinutes / 60).toFixed(2)),
        limit: policy.maxHoursPerWeek,
        anchorDate: worstWindowStart,
      },
    };
  }

  return null;
};

/** A shift counts on the day it starts, as in the constraint validator. */
const checkMaxDailyHours = ({ candidate, existing, policy }: ComplianceInput): ComplianceViolation | null => {
  if (policy.maxHoursPerDay === undefined) return null;
  const minutes = [candidate, ...existing]
    .filter((s) => s.date === candidate.date)
    .reduce((sum, s) => sum + shiftMinutes(toShiftTimes(s)), 0);
  if (!exceedsHours(minutes, policy.maxHoursPerDay)) return null;
  return {
    code: 'MAX_DAILY_HOURS',
    message: `Assignment would result in ${formatHours(minutes)}h on ${candidate.date}, exceeding the contract's maximum of ${policy.maxHoursPerDay}h a day.`,
    details: { totalHours: Number((minutes / 60).toFixed(2)), limit: policy.maxHoursPerDay },
  };
};

const checkAverageHours = ({ candidate, averages = [] }: ComplianceInput): ComplianceViolation | null => {
  for (const { counted, ...limit } of averages) {
    const average = averageHoursBreach(limit, dayLoad(counted), candidate.date, shiftMinutes(toShiftTimes(candidate)));
    if (average === null) continue;
    const totalHours = Number(average.toFixed(2));
    return {
      code: 'MAX_AVERAGE_HOURS',
      message: `Assignment would result in an average of ${totalHours}h a week over ${limit.weeks} weeks, exceeding the maximum of ${limit.hours}h.`,
      details: { totalHours, limit: limit.hours, weeks: limit.weeks },
    };
  }
  return null;
};

/* ------------------------------------------------------------------ */
/* Composite                                                           */
/* ------------------------------------------------------------------ */

/**
 * Evaluates every compliance rule and returns the aggregated result.
 * Pure function — same input always yields the same output.
 */
export const checkCompliance = (input: ComplianceInput): ComplianceResult => {
  const checks: Array<(i: ComplianceInput) => ComplianceViolation | null> = [
    checkMaxConsecutiveDays,
    checkMinRest,
    checkMaxWeeklyHours,
    checkMaxDailyHours,
    checkAverageHours,
  ];

  const violations: ComplianceViolation[] = [];
  for (const check of checks) {
    const v = check(input);
    if (v) violations.push(v);
  }

  if (violations.length === 0) return { ok: true, violations: [] };
  return { ok: false, violations };
};

/**
 * Records a refusal for the violations trend. Call it once the refused
 * transaction has rolled back: the foreign key makes this insert lock the
 * person's `users` row, so run any earlier it would wait for its own caller.
 * A failure is only logged: the caller is about to report the refusal itself.
 */
export const recordComplianceViolations = async (
  pool: Pool,
  userId: number,
  violations: ComplianceViolation[]
): Promise<void> => {
  try {
    await pool.execute(
      `INSERT INTO compliance_violations (user_id, code, message) VALUES ${violations
        .map(() => '(?, ?, ?)')
        .join(', ')}`,
      violations.flatMap((v) => [userId, v.code, v.message])
    );
  } catch (error) {
    logger.error('Failed to record compliance violations:', error);
  }
};
