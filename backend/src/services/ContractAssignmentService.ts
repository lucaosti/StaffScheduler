/**
 * Which employment contract a person is on, and over which days.
 *
 * A person has at most one contract on any day: two in force at once has no
 * defined meaning. MySQL has no exclusion constraint, so every write locks the
 * person and is checked against their whole history.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { DateUtils } from '../utils';
import { withTransaction } from '../utils/transaction';
import { AuditLogService } from './AuditLogService';

interface ContractPeriod {
  contractId: number;
  effectiveFrom: string;
  /** Null or absent: in force until something replaces it. */
  effectiveTo?: string | null;
}

interface ContractAssignment extends ContractPeriod {
  id: number;
  userId: number;
  contractName: string;
  effectiveTo: string | null;
}

const OPEN_END = '9999-12-31';

const assertPeriodFree = (others: ContractAssignment[], { effectiveFrom, effectiveTo }: ContractPeriod): void => {
  const end = effectiveTo ?? OPEN_END;
  if (end < effectiveFrom) {
    throw new ValidationError('effectiveTo must not be before effectiveFrom');
  }
  const clash = others.find((a) => a.effectiveFrom <= end && (a.effectiveTo ?? OPEN_END) >= effectiveFrom);
  if (clash) {
    throw new ValidationError(
      `This period overlaps "${clash.contractName}", in force from ${clash.effectiveFrom}` +
        `${clash.effectiveTo ? ` to ${clash.effectiveTo}` : ''}. Change or remove that one first`
    );
  }
};

const findAssigned = (history: ContractAssignment[], id: number): ContractAssignment => {
  const assigned = history.find((a) => a.id === id);
  if (!assigned) throw new NotFoundError('Contract assignment not found');
  return assigned;
};

/** An unknown contract is left to the foreign key. */
const assertActive = async (conn: PoolConnection, contractId: number): Promise<void> => {
  const [rows] = await conn.execute<RowDataPacket[]>(
    'SELECT name FROM employment_contracts WHERE id = ? AND is_active = 0',
    [contractId]
  );
  if (rows.length > 0) throw new ConflictError(`"${rows[0].name}" is no longer active. Choose an active contract`);
};

export class ContractAssignmentService {
  private readonly audit: AuditLogService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /** Contract assignments for a user, newest first. */
  async listForUser(userId: number, db: Pool | PoolConnection = this.pool): Promise<ContractAssignment[]> {
    const [rows] = await db.execute<RowDataPacket[]>(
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
      effectiveFrom: DateUtils.toDateString(r.effective_from),
      effectiveTo: r.effective_to === null ? null : DateUtils.toDateString(r.effective_to),
    }));
  }

  /** Puts a person on a contract. An open one that started earlier ends on the day before. */
  assign(userId: number, period: ContractPeriod, actorId: number): Promise<ContractAssignment> {
    return this.change(userId, actorId, 'contract_assignment.create', async (conn, history) => {
      await assertActive(conn, period.contractId);
      const replaced = history.find((a) => a.effectiveTo === null && a.effectiveFrom < period.effectiveFrom);
      assertPeriodFree(history.filter((a) => a !== replaced), period);
      if (replaced) {
        await conn.execute<ResultSetHeader>(
          'UPDATE user_employment_contracts SET effective_to = DATE_SUB(?, INTERVAL 1 DAY) WHERE id = ?',
          [period.effectiveFrom, replaced.id]
        );
      }
      const [res] = await conn.execute<ResultSetHeader>(
        `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from, effective_to)
         VALUES (?, ?, ?, ?)`,
        [userId, period.contractId, period.effectiveFrom, period.effectiveTo ?? null]
      );
      return res.insertId;
    });
  }

  /** Ends an assignment, or corrects its contract or its days. One on an inactive contract may stay on it. */
  correct(userId: number, id: number, period: ContractPeriod, actorId: number): Promise<ContractAssignment> {
    return this.change(userId, actorId, 'contract_assignment.update', async (conn, history) => {
      if (findAssigned(history, id).contractId !== period.contractId) await assertActive(conn, period.contractId);
      assertPeriodFree(history.filter((a) => a.id !== id), period);
      await conn.execute<ResultSetHeader>(
        'UPDATE user_employment_contracts SET contract_id = ?, effective_from = ?, effective_to = ? WHERE id = ?',
        [period.contractId, period.effectiveFrom, period.effectiveTo ?? null, id]
      );
      return id;
    });
  }

  /** Removes an assignment that was a mistake. */
  async remove(userId: number, id: number, actorId: number): Promise<void> {
    await this.change(userId, actorId, 'contract_assignment.delete', async (conn, history) => {
      findAssigned(history, id);
      await conn.execute<ResultSetHeader>('DELETE FROM user_employment_contracts WHERE id = ?', [id]);
      return id;
    });
  }

  /**
   * One write to a person's contracts, and the assignment whose id it returns.
   * The audit entry holds the whole history before and after, because assigning
   * a contract can also end another.
   */
  private change(
    userId: number,
    actorId: number,
    action: string,
    write: (conn: PoolConnection, history: ContractAssignment[]) => Promise<number>
  ): Promise<ContractAssignment> {
    return withTransaction(this.pool, async (conn) => {
      await conn.execute<RowDataPacket[]>('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
      const before = await this.listForUser(userId, conn);
      const id = await write(conn, before);
      const after = await this.listForUser(userId, conn);
      await this.audit.write(
        { actorId, action, entityType: 'user', entityId: userId, before: { contracts: before }, after: { contracts: after } },
        conn
      );
      return after.find((a) => a.id === id) as ContractAssignment;
    });
  }
}
