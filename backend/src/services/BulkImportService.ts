/**
 * Bulk import (F16).
 *
 * Pure parsing functions plus a DB-aware importer. Today we accept CSV text
 * for two entity types:
 *   - employees: email,firstName,lastName,role,employeeId,phone,position,hourlyRate
 *       (the `role` column holds a role NAME, e.g. "Manager", resolved against
 *        the configurable `roles` table at import time; blank means the default role)
 *   - shifts:    scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff, and breakMinutes when a break is unpaid
 *
 * The parser is hand-rolled (no csv-parser dependency surface in the public
 * API) so the pure functions stay easy to unit test. The importer runs each
 * row in a single transaction; one bad row aborts the whole import so callers
 * never end up with partial state.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { commit, usingConnection } from '../utils/transaction';
import bcrypt from 'bcrypt';
import { z, ZodSafeParseResult } from 'zod';
import { config } from '../config';
import { InvitationLink, PasswordTokenService, unusablePassword } from './PasswordTokenService';
import { EmployeeFieldPolicyService, FIELD_POLICY_VIOLATION, accountViolations, describeViolations } from './EmployeeFieldPolicyService';
import { grantRoles } from './RbacService';
import { AuditLogService, WriteAuditLogInput } from './AuditLogService';
import { UserAuthorityService } from './access/UserAuthorityService';
import { AccessPolicy } from './access/AccessPolicy';
import { assertBreaks, clockOf } from './shiftBreaks';
import { assertActiveDepartment, assertFitsSchedule } from './shiftPlacement';
import { ConflictError, NotFoundError, toAppError } from '../errors';
import { createShiftBody, createUserBody } from '../schemas';
import { User } from '../types';
import { firstProblem } from '../utils/firstProblem';

interface ImportRowError {
  row: number;
  message: string;
}

export interface ImportResult {
  inserted: number;
  errors: ImportRowError[];
  /** Set when the field policies refused the rows. */
  code?: typeof FIELD_POLICY_VIOLATION;
  /** Links to hand over; empty unless invitations were asked for without email. */
  invitationLinks?: InvitationLink[];
}

/* ------------------------------------------------------------------ */
/* Parser                                                              */
/* ------------------------------------------------------------------ */

/**
 * RFC 4180-ish CSV parser. Supports double-quoted fields, escaped quotes
 * inside quotes (`""`), and CRLF or LF line endings. Returns rows as arrays
 * of cell strings; the caller maps to typed objects.
 *
 * Excel separates columns with `;` in the languages that write decimals with a
 * comma, so a header line with a `;` outside quotes decides for the whole file.
 */
export const parseCsv = (text: string): string[][] => {
  const separator = /^(?:[^";\n]|"[^"]*")*;/.test(text) ? ';' : ',';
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
    } else if (ch === separator) {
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
  return rows;
};

/** Reads `21,50` as 21.5. `1,000` stays refused: it may be a thousand or a one. */
const toNumber = (text: string): number => Number(text.replace(/^(\d+),(\d{1,2})$/, '$1.$2'));

interface Columns {
  required: string[];
  optional?: string[];
  numeric: string[];
}

interface MappedRows<T> {
  rows: Array<T & { row: number }>;
  errors: ImportRowError[];
}

/**
 * Reads each row's cells by column name and holds them to the limits of the
 * API. `row` is the number a spreadsheet shows, so blank rows are skipped but
 * still counted.
 */
const mapRows = <T extends object>(
  rows: string[][],
  { required, optional = [], numeric }: Columns,
  validate: (cells: Record<string, string | number>) => ZodSafeParseResult<T>
): MappedRows<T> => {
  if (rows.length === 0) return { rows: [], errors: [{ row: 0, message: 'CSV is empty' }] };
  const header = rows[0].map((name) => name.trim().toLowerCase());
  const missing = required.filter((name) => !header.includes(name.toLowerCase()));
  if (missing.length > 0) {
    return { rows: [], errors: [{ row: 1, message: `Missing required columns: ${missing.join(', ')}` }] };
  }

  const mapped: MappedRows<T> = { rows: [], errors: [] };
  rows.forEach((line, index) => {
    if (index === 0 || line.every((cell) => cell.trim() === '')) return;
    const row = index + 1;
    const cells: Record<string, string | number> = {};
    for (const name of [...required, ...optional]) {
      const text = line[header.indexOf(name.toLowerCase())]?.trim();
      if (text) cells[name] = numeric.includes(name) ? toNumber(text) : text;
    }
    const blank = required.find((name) => !(name in cells));
    if (blank) {
      mapped.errors.push({ row, message: `Missing ${blank}` });
      return;
    }
    const result = validate(cells);
    if (result.success) mapped.rows.push({ ...result.data, row });
    else mapped.errors.push({ row, message: firstProblem(result.error) });
  });
  return mapped;
};

const employeeRow = createUserBody.and(z.object({ role: z.string().optional() }));

export const mapEmployeeRows = (rows: string[][]) =>
  mapRows(
    rows,
    {
      required: ['email', 'firstName', 'lastName'],
      optional: ['role', 'employeeId', 'phone', 'position', 'hourlyRate'],
      numeric: ['hourlyRate'],
    },
    // The credential is chosen for the whole file, not per row.
    (cells) => employeeRow.safeParse({ ...cells, sendInvitation: true })
  );

export const mapShiftRows = (rows: string[][]) =>
  mapRows(
    rows,
    {
      required: ['scheduleId', 'departmentId', 'date', 'startTime', 'endTime', 'minStaff', 'maxStaff'],
      optional: ['breakMinutes'],
      numeric: ['scheduleId', 'departmentId', 'minStaff', 'maxStaff', 'breakMinutes'],
    },
    (cells) => createShiftBody.safeParse(cells)
  );

/** Why the API refuses a row; an internal fault is thrown on. */
const rowError = (row: number, err: unknown): ImportRowError => {
  const refusal = toAppError(err);
  if (!refusal) throw err;
  return { row, message: refusal.message };
};

/* ------------------------------------------------------------------ */
/* Importer                                                            */
/* ------------------------------------------------------------------ */

export class BulkImportService {
  private audit: AuditLogService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /** Writes every row and one audit entry in one transaction, or nothing when any row is refused. */
  private async writeAll<T extends { row: number }>(
    rows: T[],
    write: (conn: PoolConnection, row: T) => Promise<void>,
    entry: WriteAuditLogInput
  ): Promise<ImportResult> {
    return usingConnection(this.pool, async (conn) => {
      try {
        await conn.beginTransaction();
        const errors: ImportRowError[] = [];
        for (const row of rows) {
          await write(conn, row).catch((err) => errors.push(rowError(row.row, err)));
        }
        if (errors.length > 0) {
          await conn.rollback();
          return { inserted: 0, errors };
        }
        await this.audit.write({ ...entry, throwOnFailure: true }, conn);
        await commit(conn);
        return { inserted: rows.length, errors };
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    });
  }

  /**
   * Everyone imported belongs to `orgUnitId`. Without a `defaultPassword` they
   * are invited to choose their own.
   */
  async importEmployees(csv: string, orgUnitId: number, defaultPassword: string | undefined, actor: User): Promise<ImportResult> {
    const parsed = parseCsv(csv);
    const { rows, errors } = mapEmployeeRows(parsed);
    if (errors.length > 0) return { inserted: 0, errors };
    // An import is a role grant like any other and is held to the same
    // anti-escalation rule — checked for the whole file before anything is
    // written, consistent with the all-or-nothing import (#809).
    const authority = new UserAuthorityService(this.pool, 'employee.manage');
    await authority.assertCanAssignRoleNames(actor, rows.flatMap((r) => r.role ?? []));
    if (rows.some((r) => r.role === undefined)) await authority.assertCanAssignRoles(actor, undefined);

    const policies = await new EmployeeFieldPolicyService(this.pool).list();
    const refused = rows.flatMap((r) => {
      const violations = accountViolations(r, policies, actor);
      return violations.length > 0 ? [{ row: r.row, message: describeViolations(violations) }] : [];
    });
    if (refused.length > 0) return { inserted: 0, errors: refused, code: FIELD_POLICY_VIOLATION };

    const passwordHash = await bcrypt.hash(defaultPassword ?? unusablePassword(), config.security.bcryptRounds);
    const invitations = new PasswordTokenService(this.pool);
    const invitationLinks: InvitationLink[] = [];
    const entry = {
      actorId: actor.id,
      action: 'user.import',
      entityType: 'user',
      description: `${rows.length} account(s) imported`,
      after: { created: rows.length, orgUnitId, roles: [...new Set(rows.flatMap((r) => r.role ?? []))] },
    };
    const result = await this.writeAll(rows, async (conn, r) => {
      const [existing] = await conn.execute<RowDataPacket[]>(
        `SELECT id FROM users WHERE email = ? OR employee_id = ? LIMIT 1`,
        [r.email, r.employeeId ?? null]
      );
      if (existing.length > 0) throw new ConflictError(`Email or employee ID already exists: ${r.email}`);
      let roleIds: number[] | undefined;
      if (r.role !== undefined) {
        const [roleRows] = await conn.execute<RowDataPacket[]>(`SELECT id FROM roles WHERE name = ? LIMIT 1`, [r.role]);
        if (roleRows.length === 0) throw new NotFoundError(`Unknown role: ${r.role}`);
        roleIds = [roleRows[0].id];
      }
      const [{ insertId: userId }] = await conn.execute<ResultSetHeader>(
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
      await grantRoles(conn, userId, roleIds);
      await conn.execute('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [userId, orgUnitId]);
      if (defaultPassword === undefined) {
        const link = await invitations.sendLink(userId, 'invitation', conn);
        if (link) invitationLinks.push({ email: r.email, link });
      }
    }, entry);
    return { ...result, invitationLinks };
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

    const entry = {
      actorId: actor.id,
      action: 'shift.import',
      entityType: 'shift',
      description: `${rows.length} shift(s) imported`,
      after: { created: rows.length, scheduleIds: [...new Set(rows.map((r) => r.scheduleId))] },
    };
    return this.writeAll(rows, async (conn, r) => {
      await assertFitsSchedule(conn, r.scheduleId, r);
      await assertActiveDepartment(conn, r.departmentId);
      await assertBreaks(conn, [clockOf(r)]);
      await conn.execute(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, break_minutes, min_staff, max_staff, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
        [r.scheduleId, r.departmentId, r.date, r.startTime, r.endTime, r.breakMinutes ?? 0, r.minStaff, r.maxStaff]
      );
    }, entry);
  }
}
