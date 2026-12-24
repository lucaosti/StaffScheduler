/**
 * DecisionAuthority: who may decide a pending approval.
 *
 * The inbox, its badge, the request lists and the decision itself all ask here,
 * so a person is never offered a decision they would be refused, nor refused
 * one they are offered.
 * Three ways in:
 *   - the approval is assigned to them;
 *   - it was opened to an org unit they belong to;
 *   - its assignee delegated the matching permission to them and the request
 *     lies inside that delegation (RbacService caps it at what the assignee
 *     holds now).
 * The last two never let someone decide a request they are a party to. An
 * assignee may: whether their own step needs a decision at all is the
 * workflow's setting (`autoApproveForOwner`).
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { PendingApproval } from '../../types';
import { RbacService } from '../RbacService';
import { AccessPolicy, ScopedKind } from './AccessPolicy';

const REQUESTS: Array<{ permission: string; kind: ScopedKind; column: string; table: string; parties: string[] }> = [
  { permission: 'timeoff.approve', kind: 'timeOff', column: 'time_off_request_id', table: 'time_off_requests', parties: ['user_id'] },
  { permission: 'loan.approve', kind: 'loan', column: 'employee_loan_id', table: 'employee_loans', parties: ['requested_by', 'user_id'] },
  { permission: 'shiftswap.approve', kind: 'shiftSwap', column: 'shift_swap_request_id', table: 'shift_swap_requests', parties: ['requester_user_id', 'target_user_id'] },
  { permission: 'policy.approve', kind: 'policyException', column: 'policy_exception_id', table: 'policy_exception_requests', parties: ['requested_by_user_id', 'user_id'] },
];

/** SQL over `pending_approvals pa` for "`person` (a column or `?`) is not a party to the request". */
export const notAParty = (person: string): string =>
  REQUESTS.map(
    ({ column, table, parties }) =>
      `NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.id = pa.${column} AND ${person} IN (${parties.map((p) => `r.${p}`).join(', ')}))`
  ).join(' AND ');

export class DecisionAuthority {
  private rbac: RbacService;
  private access: AccessPolicy;

  constructor(private pool: Pool) {
    this.rbac = new RbacService(pool);
    this.access = new AccessPolicy(pool);
  }

  /** SQL over `pending_approvals pa` for "this user may decide it". */
  async condition(userId: number, db: Pool | PoolConnection = this.pool): Promise<{ sql: string; params: number[] }> {
    const delegated = await this.delegatedTo(userId, db);
    return {
      sql: `(pa.assigned_to_user_id = ?
             OR (${notAParty('?')}
                 AND ((pa.open_to_structure = TRUE
                       AND pa.assigned_to_org_unit_id IN (SELECT org_unit_id FROM user_org_units WHERE user_id = ?))
                      OR ${delegated.length > 0 ? `pa.id IN (${delegated.map(() => '?').join(', ')})` : 'FALSE'})))`,
      params: [userId, ...REQUESTS.map(() => userId), userId, ...delegated],
    };
  }

  /** SQL for the id of the step of request `r` this user may decide now, or NULL. */
  async openStep(
    column: 'time_off_request_id' | 'shift_swap_request_id',
    userId: number
  ): Promise<{ sql: string; params: number[] }> {
    const { sql, params } = await this.condition(userId);
    return {
      sql: `(SELECT MAX(pa.id) FROM pending_approvals pa WHERE pa.${column} = r.id AND pa.status = 'pending' AND ${sql})`,
      params,
    };
  }

  async mayDecide(pa: PendingApproval, userId: number, db: Pool | PoolConnection = this.pool): Promise<boolean> {
    if (pa.assignedToUserId === userId) return true;
    const { sql, params } = await this.condition(userId, db);
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT 1 FROM pending_approvals pa WHERE pa.id = ? AND ${sql}`, [pa.id, ...params]);
    return rows.length > 0;
  }

  /** The open approvals this user may decide in place of their assignee. */
  private async delegatedTo(userId: number, db: Pool | PoolConnection): Promise<number[]> {
    const ids: number[] = [];
    for (const { delegatorId, permissionCode, reach } of await this.rbac.getActiveDelegations(userId, db)) {
      const request = REQUESTS.find((r) => r.permission === permissionCode);
      if (!request) continue;
      const [rows] = await db.execute<RowDataPacket[]>(
        `SELECT id, ${request.column} AS request_id FROM pending_approvals
          WHERE assigned_to_user_id = ? AND status = 'pending' AND ${request.column} IS NOT NULL`,
        [delegatorId]
      );
      const within = await this.access.within(request.kind, reach, rows.map((r) => r.request_id as number), db);
      ids.push(...rows.filter((r) => within.has(r.request_id as number)).map((r) => r.id as number));
    }
    return ids;
  }
}
