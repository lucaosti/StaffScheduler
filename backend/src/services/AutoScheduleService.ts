/**
 * Auto-schedule orchestrator (F09).
 *
 * Glues the optimization engine to the database as six named steps:
 *
 *   load    → AutoScheduleInputLoader, which owns every read
 *   build   → buildOptimizationProblem, a pure function over those rows
 *   solve   → the selected engine, with any degradation surfaced
 *   check   → whether what the run would add still fits; the rest is withheld
 *   diff    → which published commitments this run kept and which it broke
 *   persist → a replan proposal for a published schedule; a draft's rows are
 *             written in the transaction that checks them
 *
 * WHY THE STEPS ARE SEPARATE MODULES. This was one 474-line method in which the
 * eleven reads, the problem assembly, the engine call and both persistence
 * paths were divided only by comments. The assembly in particular — skill
 * parsing, contract-over-preference precedence, carried loads — could not be
 * tested without first standing up a fake pool and answering every read, so the
 * densest logic in the file was also the least reachable. It is now a pure
 * function called directly.
 *
 * Engine selection (OPTIMIZATION_ENGINE):
 *   - 'or-tools' (DEFAULT): route through the Python OR-Tools CP-SAT solver —
 *     the most optimal engine. If Python is unavailable or times out it still
 *     produces a schedule via the greedy solver, but that fallback is never
 *     silent: the result reports engine='greedy' with degraded=true and a
 *     reason, and a warning is logged. The optimum is always attempted first.
 *   - 'greedy' (a.k.a. legacy 'javascript'): explicit DRAFT mode — the fast
 *     best-effort greedy pass, chosen deliberately. Reports engine='greedy'
 *     with degraded=false so callers can tell an intentional draft from a
 *     degraded fallback.
 *
 * Because both engines are held to one shared constraint definition (see
 * optimization/constraintValidator.ts and the optimizer.parity.test.ts suite),
 * either engine's output respects the same hard rules; they differ only in how
 * close to optimal the coverage/fairness is.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withNamedLock, withTransaction } from '../utils/transaction';
import { recordWithheldAssignment } from '../observability/metrics';
import {
  coverageShortfalls,
  findOverCommitments,
  qualifiedStaffShortfalls,
} from '../optimization/constraintValidator';
import type { GenerationResult } from '@staff-scheduler/shared';
import { ScheduleOptimizer } from '../optimization/ScheduleOptimizerORTools';
import type { OptimizationProblem, ScheduleAssignment } from '../optimization/types';
import { logger } from '../config/logger';
import { config } from '../config';
import { ConflictError, OptimizationFailedError } from '../errors';
import { AuditLogService } from './AuditLogService';
import { reopenCancelled } from './reopenCancelled';
import { lockOpenShifts } from './archivedSchedules';
import { ReplanProposalService } from './ReplanProposalService';
import { AutoScheduleInputLoader } from './AutoScheduleInputLoader';
import { buildOptimizationProblem, fixedOnThisSchedule, type ScheduleInputs } from './autoScheduleProblem';
import {
  describeWithheld,
  listWithheld,
  withholdUnplaceable,
  type WithheldAssignment,
} from './generatedScheduleCompliance';
import { lockPersons } from './placement';

/** Which engine ran, and whether that was the one asked for. */
type SolveOutcome = Pick<
  GenerationResult,
  'engine' | 'solverStatus' | 'optimalityGap' | 'degraded' | 'degradedReason'
> & { assignments: ScheduleAssignment[] };

/**
 * How many assignment rows go into one INSERT.
 *
 * A month-long schedule produces hundreds to thousands, and a statement per row
 * held an open transaction — and a pooled connection shared with request
 * traffic — for the whole time. Chunking keeps each statement well under
 * max_allowed_packet.
 */
const INSERT_CHUNK_SIZE = 500;

/** How many withheld assignments one warning names before giving a count. */
const WITHHELD_LOG_LIMIT = 20;

/**
 * An outcome, with the zeros every branch shares filled in.
 *
 * The three outcomes differ in four fields out of eleven, and spelling all
 * eleven out three times buried that: whether PROPOSED reports a coverage
 * figure, or EMPTY a broken commitment, took a diff of two literals to answer.
 * Stating only what differs makes each branch's claim the thing you read.
 */
const outcome = (
  fields: Partial<GenerationResult> &
    Pick<GenerationResult, 'scheduleId' | 'status' | 'engine'>
): GenerationResult => ({
  assignmentsCreated: 0,
  totalShifts: 0,
  coveragePercentage: 0,
  understaffedShifts: [],
  qualifiedStaffShortfalls: [],
  overCommittedEmployees: [],
  keptCommitments: 0,
  brokenCommitments: [],
  degraded: false,
  ...fields,
});

export class AutoScheduleService {
  private loader: AutoScheduleInputLoader;
  private audit: AuditLogService;

  constructor(private pool: Pool) {
    this.loader = new AutoScheduleInputLoader(pool);
    this.audit = new AuditLogService(pool);
  }

  /**
   * One run per schedule at a time (#963).
   *
   * Two runs on one draft each read the same held rows, solve as if the other
   * did not exist, and both insert: the stacking the held-work fix closes for
   * sequential runs, reopened by concurrency. The queue path already joins a
   * second request to the running job (its id is per schedule), but the
   * synchronous fallback had nothing, and the two paths can also overlap each
   * other. The lock is taken here, around load → persist, so every path is
   * covered and a second caller gets a 409 instead of a duplicate solve.
   */
  async generate(scheduleId: number, createdBy: number): Promise<GenerationResult> {
    return withNamedLock(
      this.pool,
      `schedule-generate-${scheduleId}`,
      () => new ConflictError('A generation for this schedule is already running'),
      () => this.generateLocked(scheduleId, createdBy)
    );
  }

  private async generateLocked(scheduleId: number, createdBy: number): Promise<GenerationResult> {
    // Null means the schedule holds no shifts — nothing to solve, so the loader
    // stopped before the reads that could only describe who might have worked
    // them, and there are no commitments to keep or break.
    const inputs = await this.loader.load(scheduleId);
    if (inputs === null) {
      const engine = config.optimization.engine === 'or-tools' ? 'or-tools' : 'greedy';
      return outcome({ scheduleId, status: 'EMPTY', engine });
    }

    const totalShifts = inputs.shifts.length;
    const problem = buildOptimizationProblem(inputs);
    const published = inputs.schedule.status === 'published';
    const solved = await this.solve(problem, scheduleId);
    const { assignments, ...provenance } = this.reportWithheld(
      solved,
      published
        ? await withholdUnplaceable(this.pool, inputs, solved.assignments)
        : await this.persistDraft(inputs, solved.assignments, createdBy),
      scheduleId
    );
    const diff = this.diffCommitments(inputs, assignments, scheduleId);
    const report = {
      scheduleId,
      totalShifts,
      ...provenance,
      ...diff,
      ...this.describeShortfalls(problem, assignments),
    };

    // A PUBLISHED schedule is not re-planned in place; it is PROPOSED.
    //
    // Applying first and reporting afterwards inverts the decision: the change
    // to people's commitments has already happened by the time the planner can
    // judge whether it was worth making. For a draft that is right — nobody has
    // been told anything — so drafts keep the immediate path.
    //
    // Nothing is written to `shift_assignments` here: the proposal carries the
    // whole solved set, and approving it is what writes and removes rows. See
    // `ReplanProposalService` for why verify-at-apply beat re-solving at
    // approval time. `assignmentsCreated` and `coveragePercentage` stay zero
    // because reporting the proposed count would say work happened that has not.
    if (published) {
      const proposal = await new ReplanProposalService(this.pool).propose({
        scheduleId,
        proposedBy: createdBy,
        engine: provenance.engine,
        payload: {
          assignments: assignments.map((a) => ({
            shiftId: Number(a.shiftId),
            userId: Number(a.employeeId),
          })),
          ...diff,
          totalShifts,
        },
      });
      return outcome({
        ...report,
        status: 'PROPOSED',
        proposalId: proposal.id,
        proposedAssignments: proposal.payload.assignments.length,
      });
    }

    // The schedule's coverage, not this run's share of it: the problem asks
    // only for the seats a draft's held rows leave open, so what is missing
    // from it is missing from the schedule.
    const requiredSeats = inputs.shifts.reduce((sum, s) => sum + s.min_staff, 0);
    const missingSeats = report.understaffedShifts.reduce((sum, s) => sum + s.missing, 0);
    const coveragePercentage =
      requiredSeats > 0 ? Math.max(0, Math.floor(((requiredSeats - missingSeats) * 100) / requiredSeats)) : 100;
    logger.info(
      `Auto-schedule done for schedule=${scheduleId}: ${assignments.length} assignments, ` +
        `${coveragePercentage}% of ${requiredSeats} required seats filled`
    );
    return outcome({ ...report, status: 'OK', assignmentsCreated: assignments.length, coveragePercentage });
  }

  /** What the plan leaves short, measured after the check so a withheld assignment counts. */
  private describeShortfalls(
    problem: OptimizationProblem,
    assignments: ScheduleAssignment[]
  ): Pick<GenerationResult, 'understaffedShifts' | 'qualifiedStaffShortfalls' | 'overCommittedEmployees'> {
    return {
      understaffedShifts: coverageShortfalls(problem, assignments).map((s) => ({
        shiftId: Number(s.shiftId),
        missing: s.required - s.assigned,
      })),
      qualifiedStaffShortfalls: qualifiedStaffShortfalls(problem, assignments).map((s) => ({
        shiftId: Number(s.shiftId),
        skill: s.skill,
        level: s.level,
        missing: s.required - s.assigned,
      })),
      overCommittedEmployees: findOverCommitments(problem).map((o) => ({
        userId: Number(o.employeeId),
        rule: o.rule,
        detail: o.detail,
      })),
    };
  }

  /**
   * Runs the configured engine.
   *
   * The default attempts the optimum first; any fall back to greedy is
   * surfaced (engine/degraded), never silent. An explicit 'greedy'/'javascript'
   * selection is an intentional draft and skips the child-process round-trip
   * entirely.
   */
  private async solve(problem: OptimizationProblem, scheduleId: number): Promise<SolveOutcome> {
    const optimizer = new ScheduleOptimizer();

    if (config.optimization.engine !== 'or-tools') {
      logger.info(`Optimization for schedule=${scheduleId} using greedy draft engine (explicit)`);
      let assignments: ScheduleAssignment[];
      try {
        assignments = await optimizer.generateGreedySchedule(problem);
      } catch (error) {
        logger.error(`Greedy engine failed for schedule=${scheduleId}: ${error instanceof Error ? error.message : String(error)}`);
        throw new OptimizationFailedError();
      }
      return { assignments, engine: 'greedy', degraded: false };
    }

    const result = await optimizer.optimize(problem);

    // ERROR means the greedy fallback itself threw, so NO engine produced a
    // schedule and `assignments` is empty by failure, not by decision. Passed
    // on, a published schedule got a replan proposal breaking every
    // commitment and a draft an "OK" run that wrote nothing (#858) — the
    // harm #811 closed for solver statuses, through a different door. Thrown
    // here, before either persistence path, so nothing is proposed or written
    // and the planner is told the run failed.
    if (result.status === 'ERROR') {
      logger.error(`No engine produced a schedule for schedule=${scheduleId}: ${result.error ?? 'unknown error'}`);
      throw new OptimizationFailedError();
    }
    // Named positively: only a status that carries a schedule is an or-tools
    // result. optimize() already folds every other solver status into
    // GREEDY_FALLBACK (#811); listing the failures instead is how an empty
    // MODEL_INVALID answer once passed through here as a success.
    if (result.status === 'OPTIMAL' || result.status === 'FEASIBLE') {
      return {
        assignments: result.assignments,
        engine: 'or-tools',
        solverStatus: result.status,
        optimalityGap: result.optimalityGap,
        degraded: false,
      };
    }

    // optimize() already ran the greedy fallback internally; make that visible
    // instead of pretending or-tools produced the schedule.
    const degradedReason =
      result.error ?? 'OR-Tools solver was unavailable; used the greedy fallback';
    logger.warn(
      `Optimization for schedule=${scheduleId} requested or-tools but degraded to greedy: ${degradedReason}`
    );
    return { assignments: result.assignments, engine: 'greedy', degraded: true, degradedReason };
  }

  /**
   * Says what the check withheld: see `generatedScheduleCompliance` for why
   * withholding beat refusing the whole schedule.
   *
   * Reported through `degraded`, the signal the UI already treats as "this is
   * not the optimum the engine was asked for": a schedule with assignments
   * removed after solving is exactly that, whichever engine produced it. A
   * degraded reason the solve already carried is kept ahead of this one.
   *
   * Each withheld assignment is counted by rule, so a recurring disagreement
   * between the engines and the check shows on a dashboard rather than
   * only in whichever run's log someone reads. The log names the first
   * `WITHHELD_LOG_LIMIT` with a total: a run on a broken problem could
   * otherwise write thousands of entries into one line.
   */
  private reportWithheld(
    solved: SolveOutcome,
    { kept, withheld }: { kept: ScheduleAssignment[]; withheld: WithheldAssignment[] },
    scheduleId: number
  ): SolveOutcome {
    if (withheld.length === 0) return solved;

    for (const w of withheld) for (const rule of w.rules) recordWithheldAssignment(rule);
    const reason = describeWithheld(withheld);
    logger.warn(
      `Optimization for schedule=${scheduleId} (engine ${solved.engine}) produced ` +
        `${withheld.length} assignment(s) that do not fit; withheld: ` +
        listWithheld(withheld, WITHHELD_LOG_LIMIT)
    );
    return {
      ...solved,
      assignments: kept,
      degraded: true,
      degradedReason: solved.degradedReason ? `${solved.degradedReason}; ${reason}` : reason,
    };
  }

  /**
   * The DIFF IS THE DELIVERABLE, not the schedule.
   *
   * A planner approving a re-solve needs to know what CHANGED for whom, not to
   * re-read a whole month. And every broken commitment is someone who was told
   * they were working and now is not — the one thing a re-solve must never do
   * silently. `kept` is reported too, because "nothing moved" is exactly the
   * answer a re-run on unchanged inputs should give, and an empty diff is
   * indistinguishable from a diff that was never computed.
   */
  private diffCommitments(
    inputs: ScheduleInputs,
    assignments: ScheduleAssignment[],
    scheduleId: number
  ): Pick<GenerationResult, 'keptCommitments' | 'brokenCommitments'> {
    // A draft's held rows stay as they are — they were fixed work, not
    // decisions — so a commitment among them is kept by construction.
    const proposed = new Set([
      ...assignments.map((a) => `${a.employeeId}:${a.shiftId}`),
      ...fixedOnThisSchedule(inputs).map((h) => `${h.employee_id}:${h.shift_id}`),
    ]);
    const brokenCommitments = inputs.pinned
      .filter((p) => !proposed.has(`${p.employee_id}:${p.shift_id}`))
      .map((p) => ({ userId: Number(p.employee_id), shiftId: Number(p.shift_id) }));
    if (brokenCommitments.length > 0) {
      logger.warn(
        `Optimization for schedule=${scheduleId} broke ${brokenCommitments.length} published ` +
          `commitment(s); affected users: ${[...new Set(brokenCommitments.map((b) => b.userId))].join(', ')}`
      );
    }
    return { keptCommitments: inputs.pinned.length - brokenCommitments.length, brokenCommitments };
  }

  /**
   * Writes the part of a draft's plan that still fits. The plan is as old as
   * the solve, and its people may have been booked since, by hand or by another
   * schedule's run, so it is checked here with them locked. The schedule may
   * have been published too, and then only a proposal may change it (#1222).
   */
  private async persistDraft(
    inputs: ScheduleInputs,
    assignments: ScheduleAssignment[],
    createdBy: number
  ): Promise<{ kept: ScheduleAssignment[]; withheld: WithheldAssignment[] }> {
    if (assignments.length === 0) return { kept: [], withheld: [] };
    return withTransaction(this.pool, async (conn) => {
      await lockOpenShifts(conn, assignments.map((a) => Number(a.shiftId)));
      // A locking read, because a plain one would come before the people are locked.
      const [[current]] = await conn.execute<RowDataPacket[]>('SELECT status FROM schedules WHERE id = ? FOR SHARE', [
        inputs.schedule.id,
      ]);
      if (current?.status !== inputs.schedule.status) {
        throw new ConflictError('The schedule changed status while it was being generated, so nothing was saved; generate it again');
      }
      await lockPersons(conn, assignments.map((a) => Number(a.employeeId)));
      const checked = await withholdUnplaceable(conn, inputs, assignments);
      for (let i = 0; i < checked.kept.length; i += INSERT_CHUNK_SIZE) {
        const chunk = checked.kept
          .slice(i, i + INSERT_CHUNK_SIZE)
          .map((a) => ({ shiftId: Number(a.shiftId), userId: Number(a.employeeId) }));
        const [result] = await conn.execute<ResultSetHeader>(
          `INSERT IGNORE INTO shift_assignments (shift_id, user_id, status, assigned_by)
           VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}`,
          chunk.flatMap((a) => [a.shiftId, a.userId, 'pending', createdBy])
        );
        if (result.affectedRows < chunk.length) await reopenCancelled(conn, chunk, createdBy);
      }
      await this.audit.write(
        {
          actorId: createdBy,
          action: 'schedule.generate',
          entityType: 'schedule',
          entityId: Number(inputs.schedule.id),
          description: `Draft generated with ${checked.kept.length} assignment(s)`,
          after: { created: checked.kept.length, withheld: checked.withheld.length },
          throwOnFailure: true,
        },
        conn
      );
      return checked;
    });
  }
}
