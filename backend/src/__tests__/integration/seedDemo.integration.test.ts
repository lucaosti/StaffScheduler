/**
 * The demo seed, run against a real MySQL, places everyone in the organization.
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

beforeAll(async () => {
  admin = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
  });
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

it('staffs its schedules within every limit the demo sets (#1240)', async () => {
  const [assignments] = await admin.query<mysql.RowDataPacket[]>(
    'SELECT id, shift_id AS shiftId, user_id AS userId FROM shift_assignments'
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
       LEFT JOIN shift_assignments sa ON sa.shift_id = s.id
      WHERE sc.status <> 'draft'
      GROUP BY sc.id, sc.name, s.date
     HAVING COUNT(sa.id) = 0`
  );
  expect(emptyDays).toEqual([]);
}, 30_000);
