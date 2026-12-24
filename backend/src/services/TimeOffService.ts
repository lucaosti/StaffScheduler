/**
 * Time-off / leave management (F02).
 *
 * Workflow:
 *   1. Employee creates a `time_off_requests` row with status `pending`,
 *      plus the first `pending_approvals` row for the `TimeOff.Request`
 *      workflow (see ApprovalWorkflowService). That step is `unit_manager` by
 *      default, so it resolves straight to the requester's unit manager —
 *      but the workflow can be reconfigured to `unit_structure`, in which
 *      case the unit's head decides whether to keep, delegate, or open the
 *      decision to their team (ApprovalDecisionService.keepForSelf /
 *      delegateToPerson / openToStructure). A request whose approver is the
 *      requester is approved at once when the step allows it.
 *   2. Whoever is authorized to decide the pending_approvals row approves or
 *      rejects it. Approval inserts a row into `user_unavailability` and
 *      links it back via `unavailability_id`.
 *   3. Rejected and cancelled requests stay in the table for the audit trail
 *      and block no day. Approved leave can be withdrawn until it starts,
 *      which removes its block again.
 *
 * A planner can also record an absence for someone in their scope (a sick
 * call): nothing is left to decide, so it is approved as it is saved.
 *
 * An absence is whole days, or some hours of one day. Either way an approved
 * one takes the person off call and off the shifts it overlaps, which are then
 * open, and tells whoever has to cover them.
 *
 * The service is the single writer to `time_off_requests`. Routes are thin.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { LeaveYear } from '@staff-scheduler/shared';
import { withTransaction } from '../utils/transaction';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors';
import { logger } from '../config/logger';
import { AuditLogService } from './AuditLogService';
import { ApprovalWorkflowService } from './ApprovalWorkflowService';
import { ApproverResolutionService } from './ApproverResolutionService';
import { ApprovalDecisionService } from './ApprovalDecisionService';
import { LeaveService } from './LeaveService';
import { NotificationService } from './NotificationService';
import { OnCallService } from './OnCallService';
import { DateUtils } from '../utils';
import { assertNotCut, UNAVAILABLE_FOR_SHIFT_SQL, UNPAGINATED_LIMIT } from '../utils/sql';
import { memberCondition } from './access/AccessPolicy';
import { DecisionAuthority } from './access/DecisionAuthority';
import { describeAbsence, describeShift, withNote } from './requestDescriptions';

type TimeOffType = 'vacation' | 'sick' | 'personal' | 'other';
type TimeOffStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

interface UncoveredShift {
  shiftId: number;
  date: string;
  startTime: string;
  endTime: string;
  departmentName: string;
}

interface TimeOffRequest {
  id: number;
  userId: number;
  userName: string;
  startDate: string;
  endDate: string;
  /** The hours away when it takes a part of one day, null for whole days. */
  startTime: string | null;
  endTime: string | null;
  type: TimeOffType;
  reason: string | null;
  status: TimeOffStatus;
  /** Only on lists: the step the caller may decide, null when it is not theirs. */
  pendingApprovalId?: number | null;
  /** Only on lists, for a pending vacation request: what it uses of each year's leave. */
  leave?: LeaveYear[];
  reviewerId: number | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
  unavailabilityId: number | null;
  createdAt: string;
  updatedAt: string;
  /** Set only by the call that approved the absence: the shifts it left open. */
  uncoveredShifts?: UncoveredShift[];
}

interface CreateTimeOffInput {
  userId: number;
  startDate: string;
  endDate: string;
  startTime?: string;
  endTime?: string;
  type?: TimeOffType;
  reason?: string;
}

interface ListTimeOffFilters {
  /** The approver's org-unit scope over requesters; absent = unrestricted. */
  orgUnitIds?: number[];
  /** Whose decisions `pendingApprovalId` marks; absent = none is marked. */
  callerId?: number;
  userId?: number;
  status?: TimeOffStatus;
  /** Only the requests that overlap these days; each side may be open. */
  rangeStart?: string;
  rangeEnd?: string;
}

const mapRow = (row: RowDataPacket): TimeOffRequest => ({
  id: row.id as number,
  userId: row.user_id as number,
  userName: row.user_name as string,
  startDate:
    typeof row.start_date === 'string' ? row.start_date : DateUtils.fromMySQLDate(row.start_date),
  endDate:
    typeof row.end_date === 'string' ? row.end_date : DateUtils.fromMySQLDate(row.end_date),
  startTime: (row.start_time as string | null) ?? null,
  endTime: (row.end_time as string | null) ?? null,
  type: row.type as TimeOffType,
  reason: (row.reason as string) ?? null,
  status: row.status as TimeOffStatus,
  pendingApprovalId: row.pending_approval_id as number | null | undefined,
  reviewerId: (row.reviewer_id as number | null) ?? null,
  reviewedAt: (row.reviewed_at as string | null) ?? null,
  reviewNotes: (row.review_notes as string | null) ?? null,
  unavailabilityId: (row.unavailability_id as number | null) ?? null,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const REQUEST_COLUMNS = `r.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name`;
const REQUEST_FROM = 'FROM time_off_requests r JOIN users u ON u.id = r.user_id';

/** What the absent person needs to know about the shifts they had. */
const offShifts = (uncovered: UncoveredShift[]): string =>
  uncovered.length > 0 ? ' You no longer work the shifts you had in that time.' : '';

export class TimeOffService {
  private audit: AuditLogService;
  private workflows: ApprovalWorkflowService;
  private resolution: ApproverResolutionService;
  private decisions: ApprovalDecisionService;
  private notifications: NotificationService;
  private authority: DecisionAuthority;
  private leave: LeaveService;
  private onCall: OnCallService;
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.workflows = new ApprovalWorkflowService(pool);
    this.resolution = new ApproverResolutionService(pool);
    this.decisions = new ApprovalDecisionService(pool);
    this.notifications = new NotificationService(pool);
    this.authority = new DecisionAuthority(pool);
    this.leave = new LeaveService(pool);
    this.onCall = new OnCallService(pool);
  }

  /** Creates a new pending request. Range is validated; reason is optional. */
  async create(input: CreateTimeOffInput): Promise<TimeOffRequest> {
    if (!input.startDate || !input.endDate) {
      throw new ConflictError('startDate and endDate are required');
    }
    if (input.endDate < input.startDate) {
      throw new ConflictError('endDate must be on or after startDate');
    }

    const workflow = await this.workflows.requireWorkflow('TimeOff.Request');
    const { id, autoApprove } = await this.decisions.fileRequest(
      workflow,
      await this.resolution.subjectContext(input.userId),
      (conn) => this.insertRequest(conn, input),
      (timeOffRequestId) => ({ timeOffRequestId }),
      'No approver could be resolved for this time-off request — the requester has no primary organizational unit whose manager can decide it. Ask an administrator to fix the assignment.'
    );

    const created = await this.getById(id);
    if (!created) throw new Error('Failed to retrieve created time-off request');
    logger.info(`Time-off request created: id=${created.id} user=${input.userId}`);
    await this.audit.write({
      actorId: input.userId,
      action: 'time_off.create',
      entityType: 'time_off_request',
      entityId: created.id,
      description: `Time-off request created (${input.type ?? 'vacation'}) from ${describeAbsence(input)}`,
      justification: input.reason ?? null,
      after: { id: created.id, status: created.status, startDate: created.startDate, endDate: created.endDate },
    });

    return this.decisions.approveOwnStep(autoApprove, created, (note) => this.approve(created.id, input.userId, note));
  }

  /** Records an absence of someone else as already approved by `recorderId`. */
  async record(input: CreateTimeOffInput, recorderId: number): Promise<TimeOffRequest> {
    const { id, uncoveredShifts } = await withTransaction(this.pool, async (conn) => {
      // Locked so that two planners recording the same call find each other's row.
      const [people] = await conn.execute<RowDataPacket[]>(
        `SELECT 1 FROM users WHERE id = ? AND is_active = TRUE FOR UPDATE`,
        [input.userId]
      );
      if (people.length === 0) throw new NotFoundError('User not found');
      const requestId = await this.insertRequest(conn, input);
      const request = {
        ...input,
        id: requestId,
        startTime: input.startTime ?? null,
        endTime: input.endTime ?? null,
        type: input.type ?? 'vacation',
        reason: input.reason ?? null,
      };
      return { id: requestId, uncoveredShifts: await this.applyApproval(conn, request, recorderId, null) };
    });
    const recorded = await this.getById(id);
    if (!recorded) throw new Error('Failed to retrieve recorded absence');
    logger.info(`Absence recorded: id=${id} user=${input.userId} by=${recorderId}`);
    await this.audit.write({
      actorId: recorderId,
      action: 'time_off.record',
      entityType: 'time_off_request',
      entityId: id,
      description: `Absence recorded for user ${input.userId} (${recorded.type}) from ${describeAbsence(recorded)}`,
      justification: recorded.reason,
      after: { status: 'approved', unavailabilityId: recorded.unavailabilityId, uncoveredShifts },
    });
    this.notifications.notifyAsync({
      userId: recorded.userId,
      type: 'time_off.recorded',
      title: 'Absence recorded',
      body: `An absence from ${describeAbsence(recorded)} was recorded for you.${offShifts(uncoveredShifts)}`,
      link: '/time-off',
    });
    return { ...recorded, uncoveredShifts };
  }

  private async insertRequest(conn: PoolConnection, input: CreateTimeOffInput): Promise<number> {
    const [result] = await conn.execute<ResultSetHeader>(
      `INSERT INTO time_off_requests (user_id, start_date, end_date, start_time, end_time, type, reason, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [
        input.userId,
        input.startDate,
        input.endDate,
        input.startTime ?? null,
        input.endTime ?? null,
        input.type ?? 'vacation',
        input.reason ?? null,
      ]
    );
    return result.insertId;
  }

  async getById(id: number): Promise<TimeOffRequest | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.id = ? LIMIT 1`,
      [id]
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  async list(filters: ListTimeOffFilters = {}): Promise<TimeOffRequest[]> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filters.userId !== undefined) {
      conditions.push('r.user_id = ?');
      params.push(filters.userId);
    }
    if (filters.status) {
      conditions.push('r.status = ?');
      params.push(filters.status);
    }
    if (filters.rangeStart) {
      conditions.push('r.end_date >= ?');
      params.push(filters.rangeStart);
    }
    if (filters.rangeEnd) {
      conditions.push('r.start_date <= ?');
      params.push(filters.rangeEnd);
    }
    const scope = memberCondition('r.user_id', filters.orgUnitIds);
    if (scope) {
      conditions.push(scope.sql);
      params.push(...scope.params);
    }

    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const step = filters.callerId && (await this.authority.openStep('time_off_request_id', filters.callerId));
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${REQUEST_COLUMNS}, ${step ? step.sql : 'NULL'} AS pending_approval_id
         ${REQUEST_FROM}${where} ORDER BY r.start_date DESC, r.id DESC ${UNPAGINATED_LIMIT}`,
      [...(step ? step.params : []), ...params]
    );
    assertNotCut(rows, 'time-off requests');
    const requests = rows.map(mapRow);
    if (!filters.callerId) return requests;
    const toDecide = requests.filter((r) => r.status === 'pending' && r.type === 'vacation');
    const usage = await this.leave.usage(toDecide.map((r) => ({ ...r, partOfDay: r.startTime !== null })));
    toDecide.forEach((r, i) => { r.leave = usage[i]; });
    return requests;
  }

  private async findPendingApprovalId(timeOffRequestId: number): Promise<number | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM pending_approvals WHERE time_off_request_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`,
      [timeOffRequestId]
    );
    return rows.length === 0 ? null : ((rows[0] as any).id as number);
  }

  /**
   * Throws if `userId` already has an absence for the exact same range. A
   * declared unavailability of that range is not one: the absence takes it over.
   * The lock keeps two approvals of the same days from sharing one row.
   */
  private async checkNoDuplicateUnavailability(
    conn: PoolConnection,
    userId: number,
    startDate: string,
    endDate: string
  ): Promise<void> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT un.id
         FROM user_unavailability un
         JOIN time_off_requests r ON r.unavailability_id = un.id
        WHERE un.user_id = ? AND un.start_date = ? AND un.end_date = ?
        LIMIT 1 FOR UPDATE`,
      [userId, startDate, endDate]
    );
    if (rows.length > 0) {
      throw new ConflictError(`User already has unavailability recorded for ${startDate}..${endDate}`);
    }
  }

  /**
   * Everything an approved absence does: blocks the days, approves the request
   * and takes the person off call and off the shifts they still had on them,
   * which leaves those open. `reviewerId` is told which shifts, since someone has
   * to cover them.
   */
  private async applyApproval(
    conn: PoolConnection,
    request: Pick<TimeOffRequest, 'id' | 'userId' | 'startDate' | 'endDate' | 'startTime' | 'endTime' | 'type' | 'reason'>,
    reviewerId: number,
    notes: string | null
  ): Promise<UncoveredShift[]> {
    const { id, userId, startDate, endDate, startTime, endTime } = request;
    await this.checkNoDuplicateUnavailability(conn, userId, startDate, endDate);

    const [unavailRes] = await conn.execute<ResultSetHeader>(
      // Hours over a day the person declared leave it whole: they cannot work the rest of it either.
      `INSERT INTO user_unavailability (user_id, start_date, end_date, start_time, end_time, reason)
       VALUES (?, ?, ?, ?, ?, ?) AS absence
       ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(user_unavailability.id), reason = absence.reason`,
      [userId, startDate, endDate, startTime, endTime, `[time-off-request:${id}] ${request.reason ?? request.type}`]
    );
    await conn.execute(
      `UPDATE time_off_requests
          SET status = 'approved',
              reviewer_id = ?,
              reviewed_at = CURRENT_TIMESTAMP,
              review_notes = ?,
              unavailability_id = ?
        WHERE id = ?`,
      [reviewerId, notes, unavailRes.insertId, id]
    );
    await this.onCall.takeOffForAbsence(conn, userId, unavailRes.insertId, reviewerId);

    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT sa.id, s.id AS shift_id, s.date, s.start_time, s.end_time, d.name AS department_name,
              u.first_name, u.last_name
         FROM shift_assignments sa
         JOIN shifts s ON s.id = sa.shift_id
         JOIN departments d ON d.id = s.department_id
         JOIN users u ON u.id = sa.user_id
         JOIN user_unavailability un ON un.id = ? AND un.user_id = sa.user_id
        WHERE sa.status IN ('pending', 'confirmed') AND ${UNAVAILABLE_FOR_SHIFT_SQL} AND s.date >= CURDATE()
        ORDER BY s.date, s.start_time
          FOR UPDATE OF sa`,
      [unavailRes.insertId]
    );
    if (rows.length === 0) return [];
    await conn.execute(
      `UPDATE shift_assignments SET status = 'cancelled' WHERE id IN (${rows.map(() => '?').join(', ')})`,
      rows.map((r) => r.id as number)
    );
    const uncovered = rows.map((r) => ({
      shiftId: r.shift_id as number,
      date: DateUtils.toDateString(r.date),
      startTime: r.start_time as string,
      endTime: r.end_time as string,
      departmentName: r.department_name as string,
    }));
    await this.notifications.notifyWithin(conn, {
      userId: reviewerId,
      type: 'shift.uncovered',
      title: 'Shifts to cover',
      body: `${rows[0].first_name} ${rows[0].last_name} is absent and no longer works: ${uncovered
        .map(describeShift)
        .join('; ')}.`,
      link: `/shifts?staff=${uncovered[0].shiftId}`,
    });
    return uncovered;
  }

  /**
   * Approves a pending request. Authorization is delegated to
   * `ApprovalDecisionService.decidePendingApproval` (assignee, or any member
   * of the structure once opened). Only once the workflow is fully resolved
   * (`isFinalStep`) does the approval take effect (`applyApproval`), in the
   * same transaction as the decision.
   */
  async approve(
    id: number,
    reviewerId: number,
    notes: string | null = null
  ): Promise<TimeOffRequest> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Time-off request not found');
    if (existing.status !== 'pending') {
      throw new ConflictError(`Cannot approve request in status '${existing.status}'`);
    }

    const pendingApprovalId = await this.findPendingApprovalId(id);
    if (pendingApprovalId === null) {
      throw new ConflictError('No pending approval found for this time-off request');
    }

    let uncoveredShifts: UncoveredShift[] = [];
    const decision = await withTransaction(this.pool, async (conn) => {
      // First of all, as in `record`: of two absences for one person, the second sees the first.
      await conn.execute(`SELECT 1 FROM users WHERE id = ? FOR UPDATE`, [existing.userId]);
      const result = await this.decisions.decidePendingApproval(
        conn,
        pendingApprovalId,
        reviewerId,
        'approved',
        notes,
        (db) => this.resolution.subjectContext(existing.userId, db)
      );
      if (!result.isFinalStep) return result;

      const [rows] = await conn.execute<RowDataPacket[]>(
        `SELECT * FROM time_off_requests WHERE id = ? FOR UPDATE`,
        [id]
      );
      const current = mapRow(rows[0]);
      if (current.status !== 'pending') {
        throw new ConflictError(`Cannot approve request in status '${current.status}'`);
      }
      uncoveredShifts = await this.applyApproval(conn, current, reviewerId, notes);
      return result;
    });
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to retrieve approved request');
    if (!decision.isFinalStep) {
      return this.decisions.approveOwnStep(decision.autoApproveNext, refreshed, (note) =>
        this.approve(id, existing.userId, note)
      );
    }
    logger.info(`Time-off request approved: id=${id} reviewer=${reviewerId}`);
    await this.audit.write({
      actorId: reviewerId,
      action: 'time_off.approve',
      entityType: 'time_off_request',
      entityId: id,
      description: `Time-off request approved`,
      justification: notes ?? null,
      after: { status: 'approved', reviewerId, unavailabilityId: refreshed.unavailabilityId, uncoveredShifts },
    });
    this.notifications.notifyAsync({
      userId: refreshed.userId,
      type: 'time_off.approved',
      title: 'Time-off request approved',
      body: withNote(
        `Your ${refreshed.type} request for ${describeAbsence(refreshed)} has been approved.${offShifts(uncoveredShifts)}`,
        notes
      ),
    });
    return { ...refreshed, uncoveredShifts };
  }

  async reject(
    id: number,
    reviewerId: number,
    notes: string | null = null
  ): Promise<TimeOffRequest> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Time-off request not found');
    if (existing.status !== 'pending') {
      throw new ConflictError(`Cannot reject request in status '${existing.status}'`);
    }

    const pendingApprovalId = await this.findPendingApprovalId(id);
    if (pendingApprovalId === null) {
      throw new ConflictError('No pending approval found for this time-off request');
    }

    await withTransaction(this.pool, async (conn) => {
      await this.decisions.decidePendingApproval(
        conn,
        pendingApprovalId,
        reviewerId,
        'rejected',
        notes,
        (db) => this.resolution.subjectContext(existing.userId, db)
      );
      const [result] = await conn.execute<ResultSetHeader>(
        `UPDATE time_off_requests
            SET status = 'rejected',
                reviewer_id = ?,
                reviewed_at = CURRENT_TIMESTAMP,
                review_notes = ?
          WHERE id = ? AND status = 'pending'`,
        [reviewerId, notes, id]
      );
      if (result.affectedRows === 0) {
        throw new ConflictError('Cannot reject a request that is no longer pending');
      }
    });
    logger.info(`Time-off request rejected: id=${id} reviewer=${reviewerId}`);
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to retrieve rejected request');
    await this.audit.write({
      actorId: reviewerId,
      action: 'time_off.reject',
      entityType: 'time_off_request',
      entityId: id,
      description: `Time-off request rejected`,
      justification: notes ?? null,
      after: { status: 'rejected', reviewerId },
    });
    this.notifications.notifyAsync({
      userId: refreshed.userId,
      type: 'time_off.rejected',
      title: 'Time-off request rejected',
      body: withNote(`Your ${refreshed.type} request for ${describeAbsence(refreshed)} was rejected.`, notes),
    });
    return refreshed;
  }

  /**
   * Cancellation by the requesting user: of a pending request, or of approved
   * time off that has not started.
   */
  async cancel(id: number, requesterId: number): Promise<TimeOffRequest> {
    const cancelled = await this.decisions.cancelRequest(
      { timeOffRequestId: id },
      `UPDATE time_off_requests
          SET status = 'cancelled'
        WHERE id = ? AND user_id = ? AND status = 'pending'`,
      [id, requesterId]
    );
    if (!cancelled) {
      const existing = await this.getById(id);
      if (!existing) throw new NotFoundError('Time-off request not found');
      if (existing.userId !== requesterId) throw new ForbiddenError('Forbidden');
      if (existing.status !== 'approved') throw new ConflictError(`Cannot cancel request in status '${existing.status}'`);
      await this.withdraw(existing);
    }
    logger.info(`Time-off request cancelled: id=${id} user=${requesterId}`);
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to retrieve cancelled request');
    await this.audit.write({
      actorId: requesterId,
      action: 'time_off.cancel',
      entityType: 'time_off_request',
      entityId: id,
      description: cancelled ? 'Time-off request cancelled' : 'Approved time off withdrawn',
      after: { status: 'cancelled' },
    });
    return refreshed;
  }

  /**
   * Makes the days of approved time off workable again and tells whoever
   * approved it. The shifts it cost stay open: someone else may have them.
   */
  private async withdraw(request: TimeOffRequest): Promise<void> {
    const { id, userId, reviewerId, unavailabilityId } = request;
    await withTransaction(this.pool, async (conn) => {
      const [result] = await conn.execute<ResultSetHeader>(
        `UPDATE time_off_requests
            SET status = 'cancelled'
          WHERE id = ? AND status = 'approved' AND start_date > CURDATE()`,
        [id]
      );
      if (result.affectedRows === 0) throw new ConflictError('Approved time off can be withdrawn only before it starts');
      await conn.execute(`DELETE FROM user_unavailability WHERE id = ?`, [unavailabilityId]);
      if (!reviewerId || reviewerId === userId) return;
      const [[person]] = await conn.execute<RowDataPacket[]>(
        `SELECT CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id = ?`,
        [userId]
      );
      await this.notifications.notifyWithin(conn, {
        userId: reviewerId,
        type: 'time_off.withdrawn',
        title: 'Time off withdrawn',
        body: `${person.name} withdrew the time off from ${describeAbsence(request)} and can work then.`,
      });
    });
  }
}
