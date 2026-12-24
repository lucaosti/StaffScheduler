/**
 * Data migrations against a REAL MySQL server: rows written under the old
 * schema, then the remaining migrations applied on top, as an upgrade does.
 *
 * Run with: npm run test:integration (same requirements as
 * api.integration.test.ts; uses its own throwaway database).
 *
 * @author Luca Ostinelli
 */

import mysql from 'mysql2/promise';
import { migrationFiles, migrationUpSql } from '../helpers/schema';

const TEST_DB = 'staff_scheduler_itest_migrations';

let db: mysql.Connection;

beforeAll(async () => {
  db = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
  });
});

beforeEach(async () => {
  await db.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
  await db.query(`CREATE DATABASE \`${TEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await db.query(`USE \`${TEST_DB}\``);
});

afterAll(async () => {
  await db.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
  await db.end();
});

describe('employment contracts imported from user_preferences', () => {
  const files = migrationFiles();
  const backfill = files.indexOf('20260727200512_create_employment_contracts.sql');
  const repair = files.indexOf('20261223140000_repair_imported_contract_limits.sql');

  /** Adds a person with these preferences and returns their id. */
  const addPerson = async (
    email: string,
    max: number | null,
    min: number,
    consecutive: number | null
  ): Promise<number> => {
    const [user] = await db.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name) VALUES (?, 'x', 'Test', 'Person')`,
      [email]
    );
    await db.query(
      `INSERT INTO user_preferences
         (user_id, max_hours_per_week, min_hours_per_week, max_consecutive_days)
       VALUES (?, ?, ?, ?)`,
      [user.insertId, max, min, consecutive]
    );
    return user.insertId;
  };

  const contractOf = async (userId: number): Promise<mysql.RowDataPacket> => {
    const [rows] = await db.query<mysql.RowDataPacket[]>(
      `SELECT c.id, c.max_hours_per_week AS max, c.min_hours_per_week AS min,
              c.max_hours_per_day AS daily, c.max_consecutive_days AS consecutive
         FROM user_employment_contracts uec
         JOIN employment_contracts c ON c.id = uec.contract_id
        WHERE uec.user_id = ?`,
      [userId]
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  };

  it('gives each person their own limits when only the minimum hours differ', async () => {
    await db.query(migrationUpSql(files.slice(0, backfill)));
    const people = [
      { id: await addPerson('a@example.com', 40, 0, 5), max: 40, min: 0, consecutive: 5 },
      { id: await addPerson('b@example.com', 40, 20, 5), max: 40, min: 20, consecutive: 5 },
      { id: await addPerson('c@example.com', 40, 20, 5), max: 40, min: 20, consecutive: 5 },
      { id: await addPerson('d@example.com', null, 0, null), max: null, min: 0, consecutive: null },
    ];

    await db.query(migrationUpSql(files.slice(backfill)));

    for (const { id, ...limits } of people) {
      expect(await contractOf(id)).toMatchObject({ ...limits, daily: 8 });
    }
    // Still shared by the people whose limits are the same.
    expect((await contractOf(people[1].id)).id).toBe((await contractOf(people[2].id)).id);
  });

  it('leaves alone a contract edited, or preferences changed, after the import', async () => {
    await db.query(migrationUpSql(files.slice(0, backfill)));
    const onEdited = await addPerson('a@example.com', 40, 0, 5);
    const changed = await addPerson('b@example.com', 30, 10, 5);
    await db.query(migrationUpSql(files.slice(backfill, repair)));
    await db.query(
      `UPDATE employment_contracts
          SET min_hours_per_week = 12, updated_at = created_at + INTERVAL 1 DAY
        WHERE max_hours_per_week = 40`
    );
    await db.query('UPDATE user_preferences SET max_hours_per_week = 24 WHERE user_id = ?', [changed]);

    await db.query(migrationUpSql(files.slice(repair)));

    expect(await contractOf(onEdited)).toMatchObject({ max: 40, min: 12 });
    expect(await contractOf(changed)).toMatchObject({ max: 30, min: 10 });
  });
});

describe('policies saved with a value their rule cannot use (#1203)', () => {
  const files = migrationFiles();
  const cleanup = files.indexOf('20261224030000_deactivate_unusable_policies.sql');

  it('switches them off and leaves the others alone', async () => {
    await db.query(migrationUpSql(files.slice(0, cleanup)));
    const [user] = await db.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name) VALUES ('a@example.com', 'x', 'Test', 'Person')`
    );
    const saved: Array<[string, unknown, boolean]> = [
      ['min_rest_hours', { hours: 11 }, true],
      ['max_hours_week', { hours: 37.5 }, true],
      ['max_consecutive_days', { days: 6 }, true],
      ['skill_required', { skillIds: [3] }, true],
      ['manual_assignment_locked', null, true],
      ['min_rest_hours', { minRestHours: 11 }, false],
      ['min_rest_hours', { hours: 0 }, false],
      ['max_hours_week', { hours: '40' }, false],
      ['max_consecutive_days', { days: 5.5 }, false],
      ['max_consecutive_days', null, false],
      ['skill_required', { skillIds: [] }, false],
      ['rest_hours', { hours: 11 }, false],
    ];
    for (const [key, value] of saved) {
      await db.query(
        'INSERT INTO policies (policy_key, policy_value, imposed_by_user_id) VALUES (?, ?, ?)',
        [key, value === null ? null : JSON.stringify(value), user.insertId]
      );
    }

    await db.query(migrationUpSql(files.slice(cleanup)));

    const [rows] = await db.query<mysql.RowDataPacket[]>(
      'SELECT policy_key, policy_value, is_active FROM policies ORDER BY id'
    );
    expect(rows.map((r) => [r.policy_key, r.policy_value, Boolean(r.is_active)])).toEqual(saved);
  });
});
