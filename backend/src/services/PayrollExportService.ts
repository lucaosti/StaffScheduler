/**
 * Payroll export jobs: builds the batch a provider sends, and owns the
 * `payroll_export_jobs` queue rows `PayrollExportWorker` delivers.
 *
 * The hours come from closed attendance periods, which nothing can change while
 * they are closed. They are sent by category: pay is calculated by the payroll
 * system, never here (#1030).
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ConflictError } from '../errors';
import type { PayrollBatch, PayrollLineItem } from './PayrollProvider';

type PayrollExportStatus = 'pending' | 'sent' | 'failed';

export interface PayrollExportJob {
  id: number;
  provider: string;
  rangeStart: string;
  rangeEnd: string;
  status: PayrollExportStatus;
  attempts: number;
  providerReference: string | null;
  lastError: string | null;
  createdBy: number;
  createdAt: string;
  processedAt: string | null;
}

const mapRow = (row: RowDataPacket): PayrollExportJob => ({
  id: row.id as number,
  provider: row.provider as string,
  rangeStart: row.range_start as string,
  rangeEnd: row.range_end as string,
  status: row.status as PayrollExportStatus,
  attempts: row.attempts as number,
  providerReference: (row.provider_reference as string | null) ?? null,
  lastError: (row.last_error as string | null) ?? null,
  createdBy: row.created_by as number,
  createdAt: row.created_at as string,
  processedAt: (row.processed_at as string | null) ?? null,
});

export class PayrollExportService {
  constructor(private pool: Pool) {}

  /** Hours per person, summed over the periods closed inside the range. */
  async buildBatch(rangeStart: string, rangeEnd: string): Promise<PayrollBatch> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT u.id AS user_id,
              CONCAT(u.first_name, ' ', u.last_name) AS full_name,
              u.email,
              SUM(l.total_hours) AS total_hours,
              SUM(l.overtime_hours) AS overtime_hours,
              SUM(l.night_hours) AS night_hours,
              SUM(l.sunday_hours) AS sunday_hours
         FROM attendance_period_lines l
         JOIN attendance_periods p ON p.id = l.period_id
         JOIN users u ON u.id = l.user_id
        WHERE p.start_date >= ? AND p.end_date <= ?
        GROUP BY u.id, full_name, u.email
       HAVING SUM(l.total_hours) > 0
        ORDER BY full_name`,
      [rangeStart, rangeEnd]
    );
    if (rows.length === 0) throw new ConflictError('No closed attendance period with hours in this range');
    const lines: PayrollLineItem[] = rows.map((r) => ({
      userId: r.user_id,
      fullName: r.full_name,
      email: r.email,
      totalHours: Number(r.total_hours),
      overtimeHours: Number(r.overtime_hours),
      nightHours: Number(r.night_hours),
      sundayHours: Number(r.sunday_hours),
    }));
    return { rangeStart, rangeEnd, lines };
  }

  async createJob(
    provider: string,
    rangeStart: string,
    rangeEnd: string,
    createdBy: number
  ): Promise<PayrollExportJob> {
    // Refuses a range without closed hours now, not when the worker delivers it.
    await this.buildBatch(rangeStart, rangeEnd);
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO payroll_export_jobs (provider, range_start, range_end, created_by)
       VALUES (?, ?, ?, ?)`,
      [provider, rangeStart, rangeEnd, createdBy]
    );
    const job = await this.getById(res.insertId);
    if (!job) throw new Error('Failed to create payroll export job');
    return job;
  }

  async getById(id: number): Promise<PayrollExportJob | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT * FROM payroll_export_jobs WHERE id = ? LIMIT 1`,
      [id]
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  async list(): Promise<PayrollExportJob[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT * FROM payroll_export_jobs ORDER BY created_at DESC LIMIT 200`
    );
    return rows.map(mapRow);
  }
}
