/**
 * Policy validator.
 *
 * Evaluates the active policies that apply to a target (assignment, schedule,
 * shift template) and reports blocking violations. The validator does *not*
 * mutate state; it returns a structured report that callers (UI, scheduling
 * engine) can use to either:
 *   - block the operation outright, or
 *   - prompt the user to file a `PolicyExceptionRequest`.
 *
 * Supported `policy_key`s:
 *   - `min_rest_hours`        -> { hours: number }
 *   - `max_hours_week`        -> { hours: number }
 *   - `max_average_hours_week` -> { hours: number, weeks: number }
 *   - `max_average_hours_night` -> { hours: number, weeks: number }, hours a day
 *   - `max_consecutive_days`  -> { days: number }
 *   - `required_break`        -> { hours: number, minutes: number }, read by `shiftBreaks.ts`
 *   - `skill_required`        -> { skillIds: number[] }
 *   - `manual_assignment_locked` -> {}
 *
 * `PolicyService.create`/`update` refuse any other key, and the first four
 * outside the global scope.
 *
 * `staffing_min` is deliberately NOT here.
 * Minimum staffing has no per-assignment meaning: adding one person
 * to a shift can only move it toward a minimum, never away from it, so there
 * is nothing for THIS validator (which gates one candidate assignment) to
 * block. The real minimum-staffing check is `coverageShortfalls` in
 * `optimization/constraints/coverage.ts`, driven by `shifts.min_staff` /
 * `shift_templates.min_staff` — already enforced, per-shift, by both
 * scheduling engines. A scope-level (`global`/`org_unit`/`schedule`) staffing
 * policy would need to be merged into problem-building in both engines to
 * mean anything, which is a scheduling-engine change, not a validator one.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { NotFoundError } from '../errors';
import { policyValues } from '../schemas';
import { PolicyService, Policy } from './PolicyService';
import { SKILL_VALID_SQL } from './requiredSkills';

interface PolicyViolation {
  policyId: number;
  policyKey: string;
  scopeType: Policy['scopeType'];
  scopeId: number | null;
  message: string;
  /** True when an approved exception covers this person on this shift. */
  hasApprovedException: boolean;
  imposedByUserId: number;
}

interface ValidateAssignmentInput {
  userId: number;
  shiftId: number;
}

interface ValidateAssignmentResult {
  ok: boolean;
  violations: PolicyViolation[];
}

export class PolicyValidator {
  constructor(private pool: Pool) {}

  /** `db`: the transaction's connection when the caller holds locks, so it never waits for a second one. */
  async validateAssignment(
    input: ValidateAssignmentInput,
    db: Pool | PoolConnection = this.pool
  ): Promise<ValidateAssignmentResult> {
    const [shiftRows] = await db.execute<RowDataPacket[]>(
      `SELECT s.id, s.schedule_id, s.template_id, s.department_id, s.date,
              s.start_time, s.end_time
         FROM shifts s
        WHERE s.id = ? LIMIT 1`,
      [input.shiftId]
    );
    if (shiftRows.length === 0) throw new NotFoundError('Shift not found');
    const shift = shiftRows[0];

    const [orgRows] = await db.execute<RowDataPacket[]>(
      `SELECT org_unit_id FROM user_org_units WHERE user_id = ?`,
      [input.userId]
    );
    const applicable = await new PolicyService(db).listApplicable({
      orgUnitIds: orgRows.map((r) => r.org_unit_id as number),
      scheduleId: (shift.schedule_id as number | null) ?? null,
      shiftTemplateId: (shift.template_id as number | null) ?? null,
    });

    const violations: PolicyViolation[] = [];
    for (const p of applicable) {
      const message = await this.evaluate(p, { userId: input.userId, shiftId: input.shiftId }, db);
      if (!message) continue;
      const hasApprovedException = await this.hasApprovedException(p.id, input, db);
      violations.push({
        policyId: p.id,
        policyKey: p.policyKey,
        scopeType: p.scopeType,
        scopeId: p.scopeId,
        message,
        hasApprovedException,
        imposedByUserId: p.imposedByUserId,
      });
    }
    const ok = violations.every((v) => v.hasApprovedException);
    return { ok, violations };
  }

  private async hasApprovedException(
    policyId: number,
    { shiftId, userId }: ValidateAssignmentInput,
    db: Pool | PoolConnection
  ): Promise<boolean> {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT 1 FROM policy_exception_requests
        WHERE policy_id = ? AND target_type = 'shift_assignment' AND target_id = ? AND user_id = ? AND status = 'approved'
        LIMIT 1`,
      [policyId, shiftId, userId]
    );
    return rows.length > 0;
  }

  /**
   * Evaluates a single policy against a target. Returns a human-readable
   * violation message when the policy is breached, or `null` when it is
   * satisfied (or unknown / not applicable).
   *
   * Note: this is intentionally a lightweight string-based evaluator. The
   * heavy lifting for rest hours and weekly totals is performed by
   * `ComplianceEngine` (`min_rest_hours`/`max_hours_week`/`max_average_hours_week`/`max_consecutive_days`
   * feed its policy resolution chain directly, not this method). Policies
   * here only flag violations this method can decide for itself from one
   * candidate (user, shift) pair.
   */
  private async evaluate(
    p: Policy,
    target: { userId: number; shiftId: number },
    db: Pool | PoolConnection
  ): Promise<string | null> {
    switch (p.policyKey) {
      case 'manual_assignment_locked':
        return 'Manual assignments are locked by policy.';
      // LACKS_POLICY_SKILL_SQL (requiredSkills.ts) states this rule and its scopes for the engines and placement.ts.
      case 'skill_required': {
        const required = policyValues.skill_required.safeParse(p.policyValue).data?.skillIds;
        if (!required) return null; // saved before the value was checked
        const [rows] = await db.execute<RowDataPacket[]>(
          `SELECT us.skill_id FROM user_skills us
             JOIN shifts s ON s.id = ?
            WHERE us.user_id = ? AND us.skill_id IN (${required.map(() => '?').join(', ')}) AND ${SKILL_VALID_SQL}`,
          [target.shiftId, target.userId, ...required]
        );
        const held = new Set(rows.map((r) => r.skill_id as number));
        const missing = required.filter((id) => !held.has(id));
        if (missing.length === 0) return null;
        return `Missing required skill(s) for this assignment: ${missing.join(', ')}.`;
      }
      // Other policy keys are advisory unless the scheduling engine reports
      // them as blocking. We treat them as informational for the UI here.
      default:
        return null;
    }
  }
}
