/**
 * Bulk import (F16).
 *
 * Pure parsing functions plus a DB-aware importer. Today we accept CSV text
 * for two entity types:
 *   - employees: email,firstName,lastName,role,employeeId,phone,position,hourlyRate
 *       (the `role` column holds a role NAME, e.g. "Manager", resolved against
 *        the configurable `roles` table at import time)
 *   - shifts:    scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff
 *
 * The parser is hand-rolled (no csv-parser dependency surface in the public
 * API) so the pure functions stay easy to unit test. The importer runs each
 * row in a single transaction; one bad row aborts the whole import so callers
 * never end up with partial state.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { usingConnection } from '../utils/transaction';
import bcrypt from 'bcrypt';
import { config } from '../config';
import { InvitationLink, PasswordTokenService, unusablePassword } from './PasswordTokenService';
import { UserAuthorityService } from './access/UserAuthorityService';
import { AccessPolicy } from './access/AccessPolicy';
import { AuditLogService } from './AuditLogService';
import { assertFitsSchedule } from './shiftPlacement';
import { AppError } from '../errors';
import { User } from '../types';

interface ImportRowError {
  row: number;
  message: string;
}

export interface ImportResult {
  inserted: number;
  errors: ImportRowError[];
  /** Links to hand over; empty unless invitations were asked for without email. */
  invitationLinks?: InvitationLink[];
}

interface EmployeeRow {
  email: string;
  firstName: string;
  lastName: string;
  /** Role name to assign, resolved against the `roles` table at import time. */
  roleName: string;
  employeeId?: string;
  phone?: string;
  position?: string;
  hourlyRate?: number;
}

interface ShiftRow {
  scheduleId: number;
  departmentId: number;
  date: string;
  startTime: string;
  endTime: string;
  minStaff: number;
  maxStaff: number;
}

/* ------------------------------------------------------------------ */
/* Parser                                                              */
/* ------------------------------------------------------------------ */

/**
 * RFC 4180-ish CSV parser. Supports double-quoted fields, escaped quotes
 * inside quotes (`""`), and CRLF or LF line endings. Returns rows as arrays
 * of cell strings; the caller maps to typed objects.
 */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let cell = '';
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      cell = '';
      row = [];
    } else if (ch === '\r') {
      // Handled at the next \n; ignore.
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 0 && !(r.length === 1 && r[0] === ''));
};

const headerIndex = (header: string[], name: string): number => {
  const idx = header.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
  return idx;
};

export const mapEmployeeRows = (rows: string[][]): { rows: EmployeeRow[]; errors: ImportRowError[] } => {
  if (rows.length === 0) return { rows: [], errors: [{ row: 0, message: 'CSV is empty' }] };
  const header = rows[0];
  const emailIdx = headerIndex(header, 'email');
  const firstIdx = headerIndex(header, 'firstName');
  const lastIdx = headerIndex(header, 'lastName');
  const roleIdx = headerIndex(header, 'role');
  const employeeIdIdx = headerIndex(header, 'employeeId');
  const phoneIdx = headerIndex(header, 'phone');
  const positionIdx = headerIndex(header, 'position');
  const hourlyRateIdx = headerIndex(header, 'hourlyRate');

  if (emailIdx < 0 || firstIdx < 0 || lastIdx < 0 || roleIdx < 0) {
    return {
      rows: [],
      errors: [{ row: 1, message: 'Missing required columns: email, firstName, lastName, role' }],
    };
  }

  const errors: ImportRowError[] = [];
  const out: EmployeeRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const roleName = (r[roleIdx] || '').trim();
    if (roleName.length === 0) {
      errors.push({ row: i + 1, message: 'Missing role' });
      continue;
    }
    const email = (r[emailIdx] || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.push({ row: i + 1, message: `Invalid email '${email}'` });
      continue;
    }
    const hourlyRateRaw = hourlyRateIdx >= 0 ? (r[hourlyRateIdx] || '').trim() : '';
    const hourlyRate = hourlyRateRaw ? parseFloat(hourlyRateRaw) : undefined;
    out.push({
      email,
      firstName: (r[firstIdx] || '').trim(),
      lastName: (r[lastIdx] || '').trim(),
      roleName,
      employeeId: employeeIdIdx >= 0 ? (r[employeeIdIdx] || '').trim() || undefined : undefined,
      phone: phoneIdx >= 0 ? (r[phoneIdx] || '').trim() || undefined : undefined,
      position: positionIdx >= 0 ? (r[positionIdx] || '').trim() || undefined : undefined,
      hourlyRate: hourlyRate !== undefined && !isNaN(hourlyRate) ? hourlyRate : undefined,
    });
  }
  return { rows: out, errors };
};

export const mapShiftRows = (rows: string[][]): { rows: ShiftRow[]; errors: ImportRowError[] } => {
  if (rows.length === 0) return { rows: [], errors: [{ row: 0, message: 'CSV is empty' }] };
  const header = rows[0];
  const required = ['scheduleId', 'departmentId', 'date', 'startTime', 'endTime', 'minStaff', 'maxStaff'];
  const idx: Record<string, number> = {};
  for (const name of required) idx[name] = headerIndex(header, name);
  const missing = required.filter((n) => idx[n] < 0);
  if (missing.length > 0) {
    return { rows: [], errors: [{ row: 1, message: `Missing required columns: ${missing.join(', ')}` }] };
  }
  const errors: ImportRowError[] = [];
  const out: ShiftRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const scheduleId = Number(r[idx.scheduleId]);
    const departmentId = Number(r[idx.departmentId]);
    const minStaff = Number(r[idx.minStaff]);
    const maxStaff = Number(r[idx.maxStaff]);
    const date = (r[idx.date] || '').trim();
    const startTime = (r[idx.startTime] || '').trim();
    const endTime = (r[idx.endTime] || '').trim();
    if (
      !Number.isFinite(scheduleId) ||
      !Number.isFinite(departmentId) ||
      !Number.isFinite(minStaff) ||
      !Number.isFinite(maxStaff)
    ) {
      errors.push({ row: i + 1, message: 'Numeric column failed to parse' });
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      errors.push({ row: i + 1, message: `Invalid date '${date}', expected YYYY-MM-DD` });
      continue;
    }
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(startTime) || !/^\d{2}:\d{2}(:\d{2})?$/.test(endTime)) {
      errors.push({ row: i + 1, message: 'Invalid HH:mm time' });
      continue;
    }
    out.push({ scheduleId, departmentId, date, startTime, endTime, minStaff, maxStaff });
  }
  return { rows: out, errors };
};

/* ------------------------------------------------------------------ */
/* Importer                                                            */
/* ------------------------------------------------------------------ */

export class BulkImportService {
  private audit: AuditLogService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /**
   * Everyone imported belongs to `orgUnitId`. Without a `defaultPassword` they
   * are invited to choose their own.
   */
  async importEmployees(csv: string, orgUnitId: number, defaultPassword: string | undefined, actor: User): Promise<ImportResult> {
    const parsed = parseCsv(csv);
    const { rows, errors } = mapEmployeeRows(parsed);
    if (errors.length > 0) return { inserted: 0, errors };
    // Rows name their role, so an import is a role grant like any other and is
    // held to the same anti-escalation rule — checked for the whole file before
    // anything is written, consistent with the all-or-nothing import (#809).
    await new UserAuthorityService(this.pool, 'employee.manage').assertCanAssignRoleNames(actor, rows.map((r) => r.roleName));

    return usingConnection(this.pool, async (conn) => {
      try {
        await conn.beginTransaction();
        const passwordHash = await bcrypt.hash(defaultPassword ?? unusablePassword(), config.security.bcryptRounds);
        const invitations = new PasswordTokenService(this.pool);
        const invitationLinks: InvitationLink[] = [];
        let inserted = 0;
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          const [existing] = await conn.execute<RowDataPacket[]>(
            `SELECT id FROM users WHERE email = ? LIMIT 1`,
            [r.email]
          );
          if (existing.length > 0) {
            await conn.rollback();
            return {
              inserted: 0,
              errors: [{ row: i + 2, message: `Email already exists: ${r.email}` }],
            };
          }
          const [roleRows] = await conn.execute<RowDataPacket[]>(
            `SELECT id FROM roles WHERE name = ? LIMIT 1`,
            [r.roleName]
          );
          if (roleRows.length === 0) {
            await conn.rollback();
            return {
              inserted: 0,
              errors: [{ row: i + 2, message: `Unknown role: ${r.roleName}` }],
            };
          }
          const roleId = (roleRows[0] as any).id as number;
          const [userRes] = await conn.execute<ResultSetHeader>(
            `INSERT INTO users (email, password_hash, first_name, last_name, employee_id, phone, position, hourly_rate, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              r.email,
              passwordHash,
              r.firstName,
              r.lastName,
              r.employeeId ?? null,
              r.phone ?? null,
              r.position ?? null,
              r.hourlyRate ?? null,
            ]
          );
          await conn.execute(
            `INSERT IGNORE INTO user_roles (user_id, role_id, scope_org_unit_id) VALUES (?, ?, NULL)`,
            [userRes.insertId, roleId]
          );
          await conn.execute(
            'INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)',
            [userRes.insertId, orgUnitId]
          );
          if (defaultPassword === undefined) {
            const link = await invitations.invite(userRes.insertId, conn);
            if (link) invitationLinks.push({ email: r.email, link });
          }
          inserted++;
        }
        await this.audit.write(
          {
            actorId: actor.id,
            action: 'user.import',
            entityType: 'user',
            description: `${inserted} account(s) imported`,
            after: { created: inserted, orgUnitId, roles: [...new Set(rows.map((r) => r.roleName))] },
            throwOnFailure: true,
          },
          conn
        );
        await conn.commit();
        return { inserted, errors: [], invitationLinks };
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    });
  }

  /**
   * Every row names a schedule and a department, and both must lie in the
   * importer's `shift.manage` scope — checked for the whole file, one query per
   * kind, before anything is written. A row naming another unit's id is a 404
   * like any out-of-scope reference (AccessPolicy), not a row error: reporting
   * it per row would confirm that the id exists.
   */
  async importShifts(csv: string, actor: User): Promise<ImportResult> {
    const parsed = parseCsv(csv);
    const { rows, errors } = mapShiftRows(parsed);
    if (errors.length > 0) return { inserted: 0, errors };
    const policy = new AccessPolicy(this.pool);
    await policy.assertReach(actor, 'shift.manage', 'schedule', rows.map((r) => r.scheduleId));
    await policy.assertReach(actor, 'shift.manage', 'department', rows.map((r) => r.departmentId));

    return usingConnection(this.pool, async (conn) => {
      try {
        await conn.beginTransaction();
        for (const [i, r] of rows.entries()) {
          try {
            await assertFitsSchedule(conn, r.scheduleId, r);
          } catch (err) {
            if (!(err instanceof AppError)) throw err;
            errors.push({ row: i + 2, message: err.message });
            continue;
          }
          await conn.execute<ResultSetHeader>(
            `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
            [r.scheduleId, r.departmentId, r.date, r.startTime, r.endTime, r.minStaff, r.maxStaff]
          );
        }
        if (errors.length > 0) {
          await conn.rollback();
          return { inserted: 0, errors };
        }
        await this.audit.write(
          {
            actorId: actor.id,
            action: 'shift.import',
            entityType: 'shift',
            description: `${rows.length} shift(s) imported`,
            after: { created: rows.length, scheduleIds: [...new Set(rows.map((r) => r.scheduleId))] },
            throwOnFailure: true,
          },
          conn
        );
        await conn.commit();
        return { inserted: rows.length, errors };
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    });
  }
}
