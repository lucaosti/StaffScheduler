/**
 * The last check a generated schedule passes before it is persisted (#963).
 *
 * The validator proves an engine obeyed the problem it was handed; nothing
 * proves the problem described the work people hold, or that it still does
 * when the solve ends (#987). So everything a run would add goes through
 * `findUnplaceable`, which reads the work, the limits and the people itself.
 * Checking the loader's rows would repeat the loader's omissions, which is what
 * #963 was. A draft is checked inside the transaction that writes it, with the
 * shifts and the people locked; a published schedule's plan is checked here and
 * again when its proposal is applied.
 *
 * WHY WHAT DOES NOT FIT IS WITHHELD, not the whole schedule refused. Refusing
 * everything turns one bad pairing into an empty result for the planner.
 * Dropping only those assignments leaves a legal schedule at the cost of
 * coverage, which is already the accepted failure mode of a best-effort engine.
 * It is never silent: the caller reports the run as degraded with the withheld
 * assignments named, and counts them by rule.
 *
 * It does NOT guard against an engine inventing work: an assignment to a
 * shift or person the run was never given is an engine fault, and fails the
 * run instead (see `assertKnown`).
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection } from 'mysql2/promise';
import { logger } from '../config/logger';
import { OptimizationFailedError } from '../errors';
import type { ScheduleAssignment } from '../optimization/types';
import type { ScheduleInputs } from './autoScheduleProblem';
import { findUnplaceable } from './placement';

/** An assignment a run produced and was not allowed to keep, and why. */
export interface WithheldAssignment {
  userId: number;
  shiftId: number;
  /** The codes of the rules broken, for the metric. */
  rules: string[];
  /** `CODE: message` per broken rule. */
  violations: string[];
}

/** How many withheld assignments the one-line reason names before summarising. */
const REASON_DETAIL_LIMIT = 5;

/**
 * An assignment to a shift or person the run was never given is not a
 * compliance question: no engine may produce one, so it is a fault in the
 * engine, and nothing the run produced can be trusted to be what was asked.
 */
const assertKnown = (inputs: ScheduleInputs, assignments: ScheduleAssignment[]): void => {
  const shifts = new Set(inputs.shifts.map((s) => String(s.id)));
  const people = new Set(inputs.employees.map((e) => String(e.id)));
  const foreign = assignments.filter((a) => !shifts.has(a.shiftId) || !people.has(a.employeeId));
  if (foreign.length === 0) return;
  logger.error(
    `Optimization for schedule=${inputs.schedule.id} returned ${foreign.length} assignment(s) ` +
      `to shifts or people it was never given: ` +
      foreign
        .slice(0, REASON_DETAIL_LIMIT)
        .map((a) => `user ${a.employeeId} shift ${a.shiftId}`)
        .join(', ')
  );
  throw new OptimizationFailedError();
};

/**
 * Splits a run's assignments into those that fit and those that do not. Throws
 * OptimizationFailedError when the run assigned a shift or person it was never
 * given.
 */
export const withholdUnplaceable = async (
  db: Pool | PoolConnection,
  inputs: ScheduleInputs,
  assignments: ScheduleAssignment[]
): Promise<{ kept: ScheduleAssignment[]; withheld: WithheldAssignment[] }> => {
  assertKnown(inputs, assignments);
  const { id: scheduleId, status } = inputs.schedule;
  const refused = await findUnplaceable(
    db,
    assignments.map((a) => ({ userId: Number(a.employeeId), shiftId: Number(a.shiftId) })),
    // A draft keeps its rows; a published schedule's proposal replaces them.
    { plan: { scheduleId, replaces: status === 'published' } }
  );
  const refusedKeys = new Set(refused.map((r) => `${r.shiftId}:${r.userId}`));
  return {
    kept: assignments.filter((a) => !refusedKeys.has(`${a.shiftId}:${a.employeeId}`)),
    withheld: refused.map(({ userId, shiftId, violations }) => ({
      userId,
      shiftId,
      rules: violations.map((v) => v.code),
      violations: violations.map((v) => `${v.code}: ${v.message}`),
    })),
  };
};

/** The first `limit` withheld assignments, named, and how many more there were. */
export const listWithheld = (withheld: WithheldAssignment[], limit = REASON_DETAIL_LIMIT): string => {
  const named = withheld
    .slice(0, limit)
    .map((w) => `user ${w.userId} on shift ${w.shiftId} (${w.violations.join('; ')})`);
  const more = withheld.length > limit ? `; and ${withheld.length - limit} more` : '';
  return `${named.join('; ')}${more}`;
};

/** The degraded reason a run with withheld assignments reports. */
export const describeWithheld = (withheld: WithheldAssignment[]): string =>
  `Withheld ${withheld.length} generated assignment(s) that do not fit: ${listWithheld(withheld)}`;
