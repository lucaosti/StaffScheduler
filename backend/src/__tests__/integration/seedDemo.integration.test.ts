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
    'SELECT policy_id, target_id, user_id, status FROM policy_exception_requests ORDER BY id'
  );
  expect(exceptions.map((e) => e.status)).toEqual(['pending', 'approved']);
  for (const e of exceptions) {
    const { violations } = await validator.validateAssignment({ userId: e.user_id, shiftId: e.target_id });
    expect(violations).toEqual([
      expect.objectContaining({ policyId: e.policy_id, hasApprovedException: e.status === 'approved' }),
    ]);
  }
});

it('leaves the pending exception to the owner of its policy, who can approve it (#1178)', async () => {
  const { PolicyExceptionService } = require('../../services/PolicyExceptionService') as typeof import('../../services/PolicyExceptionService');
  const pool = mysql.createPool({ ...connection, database: SEED_DB });
  const exceptions = new PolicyExceptionService(pool);
  const [pending] = await exceptions.list({ status: 'pending' });
  const [[policy]] = await admin.query<mysql.RowDataPacket[]>('SELECT imposed_by_user_id AS owner FROM policies WHERE id = ?', [pending.policyId]);
  expect(await exceptions.approve(pending.id, policy.owner)).toMatchObject({ status: 'approved' });
  await pool.end();
});
