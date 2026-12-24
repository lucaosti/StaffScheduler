/**
 * The demo seed, run against a real MySQL, places everyone in the organization
 * and files only exceptions that change something and can be decided.
 *
 * @author Luca Ostinelli
 */

// The seed reads the database name when it is imported, so it is loaded lazily.
const SEED_DB = process.env.SEED_DB_NAME || 'staff_scheduler_seed';
process.env.DB_NAME = SEED_DB;

import mysql from 'mysql2/promise';
import { findUnplaceable, type Placement } from '../../services/placement';
import { migrationUpSql } from '../helpers/schema';

let admin: mysql.Connection;

const emails = async (sql: string): Promise<string[]> => {
  const [rows] = await admin.query<mysql.RowDataPacket[]>(sql);
  return rows.map((row) => row.email as string);
};

const connection = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  dateStrings: ['DATE' as const], // as the app's own pool reads them
};

beforeAll(async () => {
  admin = await mysql.createConnection({ ...connection, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${SEED_DB}\``);
  await admin.query(`CREATE DATABASE \`${SEED_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${SEED_DB}\``);
  await admin.query(migrationUpSql());
  const { seedDemo } = require('../../../scripts/seed-demo') as typeof import('../../../scripts/seed-demo');
  await seedDemo();
}, 90_000);

afterAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS \`${SEED_DB}\``);
  await admin.end();
});

describe('demo seed organization (#948)', () => {
  it('gives every active user exactly one primary org unit', async () => {
    expect(
      await emails(
        `SELECT u.email FROM users u
           LEFT JOIN user_org_units p ON p.user_id = u.id AND p.is_primary = 1
          WHERE u.is_active = 1 GROUP BY u.id HAVING COUNT(p.id) <> 1`
      )
    ).toEqual([]);
  });

  it('puts everyone but the administrator in the unit of one of their departments, which has a manager', async () => {
    expect(
      await emails(
        `SELECT u.email FROM users u
           JOIN user_org_units p ON p.user_id = u.id AND p.is_primary = 1
           JOIN org_units ou ON ou.id = p.org_unit_id
          WHERE ou.manager_user_id IS NULL
             OR NOT EXISTS (SELECT 1 FROM user_departments ud JOIN departments d ON d.id = ud.department_id
                             WHERE ud.user_id = u.id AND d.org_unit_id = ou.id)`
      )
    ).toEqual(['admin@demo.staffscheduler.local']);
  });
});

it('files exceptions only to a policy that stops the person on the shift (#1178)', async () => {
  const { PolicyValidator } = require('../../services/PolicyValidator') as typeof import('../../services/PolicyValidator');
  const validator = new PolicyValidator(admin as unknown as mysql.Pool);
  const [exceptions] = await admin.query<mysql.RowDataPacket[]>(
    'SELECT policy_id, target_id, user_id, status FROM policy_exception_requests ORDER BY status'
  );
  expect(exceptions.map((e) => e.status)).toEqual(['pending', 'approved']);
  for (const e of exceptions) {
    const { violations } = await validator.validateAssignment({ userId: e.user_id, shiftId: e.target_id });
    expect(violations).toEqual([
      expect.objectContaining({ policyId: e.policy_id, hasApprovedException: e.status === 'approved' }),
    ]);
  }
});

it('staffs its schedules within every limit the demo sets (#1240)', async () => {
  const [assignments] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT id, shift_id AS shiftId, user_id AS userId FROM shift_assignments WHERE status <> 'cancelled'"
  );
  // As if everyone moved to the shift they have: each is judged against the others.
  const moving = assignments.map((a) => a.id as number);
  expect(await findUnplaceable(admin as mysql.PoolConnection, assignments as Placement[], { moving })).toEqual([]);

  // A move takes no new seat, so the check above says nothing about the size of a shift.
  const [overfull] = await admin.query<mysql.RowDataPacket[]>(
    `SELECT s.id FROM shifts s JOIN shift_assignments sa ON sa.shift_id = s.id
      GROUP BY s.id, s.max_staff HAVING COUNT(*) > s.max_staff`
  );
  expect(overfull).toEqual([]);

  const [emptyDays] = await admin.query<mysql.RowDataPacket[]>(
    `SELECT sc.name, s.date
       FROM schedules sc
       JOIN shifts s ON s.schedule_id = sc.id
       LEFT JOIN shift_assignments sa ON sa.shift_id = s.id AND sa.status <> 'cancelled'
      WHERE sc.status <> 'draft'
      GROUP BY sc.id, sc.name, s.date
     HAVING COUNT(sa.id) = 0`
  );
  expect(emptyDays).toEqual([]);
}, 30_000);

it('writes only rows the app itself could have written (#1240)', async () => {
  const none = async (sql: string) => expect((await admin.query<mysql.RowDataPacket[]>(sql))[0]).toEqual([]);

  for (const [table, reference] of [
    ['time_off_requests', 'time_off_request_id'],
    ['employee_loans', 'employee_loan_id'],
    ['shift_swap_requests', 'shift_swap_request_id'],
    ['policy_exception_requests', 'policy_exception_id'],
  ]) {
    const [statuses] = await admin.query<mysql.RowDataPacket[]>(`SELECT DISTINCT status FROM ${table}`);
    expect(statuses.map((r) => r.status)).toEqual(expect.arrayContaining(['pending', 'approved']));
    // No request without its approval step, nor a decision its step does not hold.
    await none(
      `SELECT r.id, r.status, pa.status AS step FROM ${table} r LEFT JOIN pending_approvals pa ON pa.${reference} = r.id
        WHERE NOT (pa.status <=> IF(r.status = 'declined', 'rejected', r.status))`
    );
  }
  await none(
    `SELECT r.id FROM time_off_requests r
       LEFT JOIN user_unavailability un
         ON un.id = r.unavailability_id AND un.user_id = r.user_id AND un.start_date = r.start_date AND un.end_date = r.end_date
      WHERE r.status = 'approved' AND un.id IS NULL`
  );
  await none(
    `SELECT r.id FROM shift_swap_requests r
       JOIN shift_assignments given ON given.id = r.requester_assignment_id
       JOIN shift_assignments taken ON taken.id = r.target_assignment_id
      WHERE given.shift_id = taken.shift_id
         OR given.user_id <> IF(r.status = 'approved', r.target_user_id, r.requester_user_id)
         OR taken.user_id <> IF(r.status = 'approved', r.requester_user_id, r.target_user_id)`
  );
  await none("SELECT id FROM shift_assignments WHERE NOT is_pinned AND status <> 'cancelled'");
  await none('SELECT id FROM delegations WHERE starts_at >= expires_at');
  const [punches] = await admin.query<mysql.RowDataPacket[]>('SELECT DISTINCT status, shift_assignment_id IS NULL AS stray FROM attendance_records');
  expect(punches).toHaveLength(2);
  expect(punches).toEqual(expect.arrayContaining([{ status: 'pending', stray: 0 }, { status: 'approved', stray: 0 }]));
});

it('leaves every pending request to the person it is assigned to, who can approve it (#1178, #1232)', async () => {
  const { TimeOffService } = require('../../services/TimeOffService') as typeof import('../../services/TimeOffService');
  const { EmployeeLoanService } = require('../../services/EmployeeLoanService') as typeof import('../../services/EmployeeLoanService');
  const { ShiftSwapService } = require('../../services/ShiftSwapService') as typeof import('../../services/ShiftSwapService');
  const { PolicyExceptionService } = require('../../services/PolicyExceptionService') as typeof import('../../services/PolicyExceptionService');
  const pool = mysql.createPool({ ...connection, database: SEED_DB });
  const services = {
    time_off_requests: new TimeOffService(pool),
    employee_loans: new EmployeeLoanService(pool),
    shift_swap_requests: new ShiftSwapService(pool),
    policy_exception_requests: new PolicyExceptionService(pool),
  };
  const approved: string[] = [];
  for (const [table, reference] of [
    ['time_off_requests', 'time_off_request_id'],
    ['employee_loans', 'employee_loan_id'],
    ['shift_swap_requests', 'shift_swap_request_id'],
    ['policy_exception_requests', 'policy_exception_id'],
  ] as const) {
    const [requests] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT r.id, pa.assigned_to_user_id AS approver
         FROM ${table} r LEFT JOIN pending_approvals pa ON pa.${reference} = r.id AND pa.status = 'pending'
        WHERE r.status = 'pending'`
    );
    for (const { id, approver } of requests) {
      expect(await services[table].approve(id, approver)).toMatchObject({ status: 'approved' });
      approved.push(table);
    }
  }
  await pool.end();
  expect(approved).toEqual([
    'time_off_requests',
    'time_off_requests',
    'employee_loans',
    'shift_swap_requests',
    'policy_exception_requests',
  ]);
});
