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
