/**
 * Re-solving a published schedule proposes; approving is what applies it.
 *
 * WHY THIS EXISTS. `generate` used to write its result and report the diff
 * afterwards, so a planner learned that fourteen people had moved by reading
 * the response. For a draft that is right — nobody has been told anything. For
 * a published schedule it inverts the decision: the change to people's
 * commitments has already happened before anyone can judge whether it was
 * worth making.
 *
 * WHAT THIS FIXED ALONG THE WAY. The old persist path was `INSERT IGNORE` and
 * nothing else — no delete. Assignments the optimizer chose NOT to re-propose
 * survived the run untouched, so `brokenCommitments` named people who were
 * still assigned in every read path the app has. It described a removal that
 * never happened, and a schedule re-solved twice was the union of both solves
 * rather than the second one. Applying a proposal removes what the approved
 * plan leaves out, which is what makes the diff true.
 *
 * THE STALENESS PROBLEM, AND WHY VERIFY-AT-APPLY WON. A proposal sits between
 * solving and deciding, and the world moves in between. Three approaches:
 *
 *   - re-solve at approval with the same pins and require the diff to match.
 *     Rejected: a solver is not required to return the same optimum twice, so
 *     an approved diff could legitimately fail to reproduce, and the planner
 *     would have approved a decision the system then declines to make.
 *   - apply wholesale and let the foreign keys complain. Rejected: it would
 *     half-apply, and the failure mode is people assigned to shifts that no
 *     longer exist.
 *   - verify the stored plan against live data and refuse as a whole if
 *     anything it depends on has changed. Chosen. What gets applied is exactly
 *     what was approved, or nothing, and the planner re-solves against the new
 *     reality — which is the honest answer to "the world moved".
 *
 * The verification covers everything a manual assignment is checked for: the
 * plan was legal when it was solved, but its people may have been booked, gone
 * absent or left since, and a proposal can wait for days (#987). It runs with
 * the shifts and the people locked, so nothing changes before the commit.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import type { ReplanProposal } from '@staff-scheduler/shared';
import { ValidationUtils } from '../utils';
import { commit, usingConnection, withTransaction } from '../utils/transaction';
import { ConflictError, NotFoundError } from '../errors';
import { logger } from '../config/logger';
import { AuditLogService } from './AuditLogService';
import { reopenCancelled } from './reopenCancelled';
import { lockOpenSchedule, lockOpenShifts } from './archivedSchedules';
import { withShiftNotices } from './shiftNotices';
import { assertPlaceable, lockPersons } from './placement';
import { inClause } from '../utils/sql';
import { HAS_RECORDS_SQL } from './assignmentRecords';

type ReplanPayload = ReplanProposal['payload'];

const mapProposal = (row: RowDataPacket): ReplanProposal => ({
  id: row.id as number,
  scheduleId: row.schedule_id as number,
  proposedBy: (row.proposed_by as number | null) ?? null,
  status: row.status as ReplanProposal['status'],
  engine: row.engine as string,
  // Both driver shapes accepted, and a corrupted payload renders as an empty
  // plan rather than failing the whole proposal list — a proposal whose
  // payload cannot be read proposes nothing, which is the honest reading and
  // the safe one: `apply` has nothing to write.
  payload: ValidationUtils.parseJsonColumn<ReplanPayload>(
    row.payload,
    { assignments: [], brokenCommitments: [], keptCommitments: 0, totalShifts: 0 },
    'schedule_replan_proposals.payload'
  ),
  decidedBy: (row.decided_by as number | null) ?? null,
  decisionReason: (row.decision_reason as string | null) ?? null,
  createdAt: String(row.created_at),
});

export class ReplanProposalService {
  private audit: AuditLogService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /**
   * Records a solved plan for a published schedule, awaiting a decision.
   *
   * Any pending proposal for the same schedule is superseded first. Keeping
   * both would let a planner approve a diff computed against inputs that have
   * since changed, and would make "the pending proposal" ambiguous — the newer
   * one is the only one that reflects the current problem.
   */
  async propose(input: {
    scheduleId: number;
    proposedBy: number | null;
    engine: string;
    payload: ReplanPayload;
  }): Promise<ReplanProposal> {
    return usingConnection(this.pool, async (conn) => {
      try {
        await conn.beginTransaction();
        // The schedule may have been archived while the engine ran.
        await lockOpenSchedule(conn, input.scheduleId);
        const [superseded] = await conn.execute<ResultSetHeader>(
          `UPDATE schedule_replan_proposals
              SET status = 'superseded', updated_at = CURRENT_TIMESTAMP
            WHERE schedule_id = ? AND status = 'pending'`,
          [input.scheduleId]
        );
        const [res] = await conn.execute<ResultSetHeader>(
          `INSERT INTO schedule_replan_proposals (schedule_id, proposed_by, engine, payload)
           VALUES (?, ?, ?, ?)`,
          [input.scheduleId, input.proposedBy, input.engine, JSON.stringify(input.payload)]
        );
        await this.audit.write(
          {
            actorId: input.proposedBy,
            action: 'schedule.replan_propose',
            entityType: 'schedule',
            entityId: input.scheduleId,
            description: `Re-plan #${res.insertId} proposed`,
            after: { proposalId: res.insertId, assignments: input.payload.assignments.length, engine: input.engine },
            throwOnFailure: true,
          },
          conn
        );
        await commit(conn);
        if (superseded.affectedRows > 0) {
          logger.info(
            `Replan proposal for schedule=${input.scheduleId} superseded ` +
              `${superseded.affectedRows} pending proposal(s)`
          );
        }
        logger.info(
          `Replan proposal ${res.insertId} recorded for schedule=${input.scheduleId}: ` +
            `${input.payload.assignments.length} assignment(s), ` +
            `${input.payload.brokenCommitments.length} commitment(s) at risk`
        );
        return this.getById(res.insertId);
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    });
  }

  async getById(id: number): Promise<ReplanProposal> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT * FROM schedule_replan_proposals WHERE id = ?',
      [id]
    );
    if (rows.length === 0) throw new NotFoundError('Replan proposal not found');
    return mapProposal(rows[0]);
  }

  /** Proposals for a schedule, newest first, with the names of the people in them. */
  async listForSchedule(scheduleId: number): Promise<ReplanProposal[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT * FROM schedule_replan_proposals WHERE schedule_id = ? ORDER BY id DESC',
      [scheduleId]
    );
    const proposals = rows.map(mapProposal);
    const ids = [...new Set(proposals.flatMap(({ payload }) =>
      [...payload.assignments, ...payload.brokenCommitments].map(({ userId }) => userId)))];
    if (ids.length === 0) return proposals;
    const [people] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id IN (${inClause(ids)})`
    );
    return proposals.map((proposal) => ({ ...proposal, people: people as Array<{ id: number; name: string }> }));
  }

  async reject(id: number, decidedBy: number, reason?: string | null): Promise<ReplanProposal> {
    const { scheduleId } = await this.getById(id);
    await withTransaction(this.pool, async (conn) => {
      const [res] = await conn.execute<ResultSetHeader>(
        `UPDATE schedule_replan_proposals
            SET status = 'rejected', decided_by = ?, decided_at = CURRENT_TIMESTAMP,
                decision_reason = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'`,
        [decidedBy, reason ?? null, id]
      );
      if (res.affectedRows === 0) await this.explainUndecidable(id);
      await this.audit.write(
        {
          actorId: decidedBy,
          action: 'schedule.replan_reject',
          entityType: 'schedule',
          entityId: scheduleId,
          description: `Re-plan #${id} rejected`,
          justification: reason,
          throwOnFailure: true,
        },
        conn
      );
    });
    logger.info(`Replan proposal ${id} rejected by user=${decidedBy}`);
    return this.getById(id);
  }

  /**
   * Applies an approved plan: the schedule becomes exactly what was proposed.
   *
   * Everything happens in one transaction, including the deletions. A partial
   * application is the one outcome worse than no application at all — it would
   * leave shifts unstaffed that the approved plan staffs, with no record of
   * which half took effect.
   */
  async apply(
    id: number,
    decidedBy: number,
    reason?: string | null
  ): Promise<{ proposal: ReplanProposal; inserted: number; removed: number }> {
    const proposal = await this.getById(id);
    if (proposal.status !== 'pending') {
      throw new ConflictError(
        `Cannot apply a proposal in '${proposal.status}' status — only a pending one can be applied`
      );
    }

    const { assignments } = proposal.payload;
    const keep = new Set(assignments.map((a) => `${a.shiftId}:${a.userId}`));
    const { inserted, removed } = await withTransaction(this.pool, async (conn) => {
      const shiftIds = await this.lockPlan(conn, proposal);

      // The status guard is the concurrency backstop: two approvers clicking at
      // once would otherwise both pass the read above and apply the same plan
      // twice, the second one deleting assignments the first had just written.
      const [claimed] = await conn.execute<ResultSetHeader>(
        `UPDATE schedule_replan_proposals
            SET status = 'applied', decided_by = ?, decided_at = CURRENT_TIMESTAMP,
                decision_reason = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'`,
        [decidedBy, reason ?? null, id]
      );
      if (claimed.affectedRows === 0) throw new ConflictError('This proposal has just been decided by someone else');

      await assertPlaceable(conn, assignments, { plan: { scheduleId: proposal.scheduleId, replaces: true } });

      // Remove what the approved plan leaves out. Scoped to this schedule's
      // shifts and to live assignments: a declined or cancelled row is not
      // something the plan is replacing.
      const [existing] = await conn.execute<RowDataPacket[]>(
        `SELECT sa.id, sa.shift_id, sa.user_id, sa.is_pinned, s.date
           FROM shift_assignments sa
           JOIN shifts s ON s.id = sa.shift_id
          WHERE s.schedule_id = ?
            AND sa.status IN ('pending', 'confirmed')`,
        [proposal.scheduleId]
      );
      const lost = existing.filter((r) => !keep.has(`${r.shift_id}:${r.user_id}`));

      let removedRows = 0;
      let insertedRows = 0;
      await withShiftNotices(this.pool, conn, shiftIds, decidedBy, async () => {
        if (lost.length > 0) {
          // Ids are interpolated because an IN list cannot be one bound
          // parameter; they come from a SELECT this method just issued, so they
          // are integers by construction rather than by validation.
          const ids = inClause(lost.map((r) => r.id as number));
          // An assignment with a swap or attendance is history: it is cancelled, not deleted.
          const [cancelled] = await conn.execute<ResultSetHeader>(
            `UPDATE shift_assignments sa SET sa.status = 'cancelled' WHERE sa.id IN (${ids}) AND ${HAS_RECORDS_SQL}`
          );
          const [deleted] = await conn.execute<ResultSetHeader>(
            `DELETE FROM shift_assignments WHERE id IN (${ids}) AND status <> 'cancelled'`
          );
          removedRows = cancelled.affectedRows + deleted.affectedRows;
        }

        // Insert what is new. Pinned on arrival: the schedule is published, so
        // an assignment in the approved plan is a commitment the moment it
        // exists — the same rule publishing itself applies.
        const CHUNK = 500;
        for (let i = 0; i < assignments.length; i += CHUNK) {
          const chunk = assignments.slice(i, i + CHUNK);
          const [ins] = await conn.execute<ResultSetHeader>(
            `INSERT IGNORE INTO shift_assignments (shift_id, user_id, status, assigned_by, is_pinned)
             VALUES ${chunk.map(() => '(?, ?, ?, ?, TRUE)').join(', ')}`,
            chunk.flatMap((a) => [a.shiftId, a.userId, 'pending', decidedBy])
          );
          insertedRows += ins.affectedRows;
          if (ins.affectedRows < chunk.length) {
            insertedRows += (await reopenCancelled(conn, chunk, decidedBy)).affectedRows;
          }
        }
      });
      await this.auditLosses(conn, proposal, lost, decidedBy);
      await this.audit.write(
        {
          actorId: decidedBy,
          action: 'schedule.replan_apply',
          entityType: 'schedule',
          entityId: proposal.scheduleId,
          description: `Re-plan #${id} applied`,
          justification: reason,
          after: { proposalId: id, inserted: insertedRows, removed: removedRows },
          throwOnFailure: true,
        },
        conn
      );
      return { inserted: insertedRows, removed: removedRows };
    });

    logger.info(
      `Replan proposal ${id} applied by user=${decidedBy}: ` +
        `+${inserted} assignment(s), -${removed}`
    );
    return { proposal: await this.getById(id), inserted, removed };
  }

  /**
   * Records each published commitment the plan broke. `withShiftNotices` has
   * already told the people concerned, in the same transaction.
   */
  private async auditLosses(
    conn: PoolConnection,
    proposal: ReplanProposal,
    losses: RowDataPacket[],
    decidedBy: number
  ): Promise<void> {
    const broken = losses.filter((r) => Boolean(r.is_pinned));
    if (broken.length === 0) return;

    // One audit row per broken commitment, not per person: the record is of
    // what happened to each assignment.
    //
    // THE ACTOR IS THE APPROVER, deliberately. The optimizer produced the plan,
    // but a person decided to apply it — which is the whole point of the
    // proposal step. Attributing it to a machine would now be the synthetic
    // attribution, hiding a real decision behind one.
    for (const row of broken) {
      await this.audit.write(
        {
          actorId: decidedBy,
          action: 'schedule.commitment_broken',
          entityType: 'shift_assignment',
          entityId: row.id as number,
          description:
            `Commitment broken by replan proposal #${proposal.id}: user ${row.user_id} ` +
            `removed from shift ${row.shift_id} on ${row.date}`,
          before: { userId: row.user_id, shiftId: row.shift_id, isPinned: true },
          throwOnFailure: true,
        },
        conn
      );
    }

    logger.warn(`Replan proposal ${proposal.id} broke ${broken.length} commitment(s)`);
  }

  /**
   * Locks the schedule's shifts, the schedule and the people the plan names, and
   * returns the shifts. Refuses the whole plan if any of them is gone: a plan that is 95%
   * still valid is not 95% approved, because the planner judged a diff, and a
   * subset of it is a schedule nobody agreed to.
   */
  private async lockPlan(conn: PoolConnection, { scheduleId, payload }: ReplanProposal): Promise<number[]> {
    const [shifts] = await conn.execute<RowDataPacket[]>(
      `SELECT id FROM shifts WHERE schedule_id = ? ORDER BY id FOR UPDATE`,
      [scheduleId]
    );
    const shiftIds = shifts.map((s) => s.id as number);
    if (shiftIds.length > 0) await lockOpenShifts(conn, shiftIds);
    if (payload.assignments.length === 0) return shiftIds;

    if (!payload.assignments.every((a) => shiftIds.includes(a.shiftId))) {
      throw new ConflictError(
        'This plan refers to shifts that have since been deleted or moved to another schedule. ' +
          'Re-run the optimizer to plan against the current schedule.'
      );
    }

    const userIds = [...new Set(payload.assignments.map((a) => a.userId))];
    if ((await lockPersons(conn, userIds)).length !== userIds.length) {
      throw new ConflictError(
        'This plan assigns work to people who are no longer active. ' +
          'Re-run the optimizer to plan against the current staff.'
      );
    }
    return shiftIds;
  }

  /** Turns a no-op status update into the reason it was a no-op. */
  private async explainUndecidable(id: number): Promise<never> {
    const current = await this.getById(id);
    throw new ConflictError(
      `Cannot decide a proposal in '${current.status}' status — only a pending one can be decided`
    );
  }
}
