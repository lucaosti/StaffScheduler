/**
 * API integration tests against a REAL MySQL server.
 *
 * Unlike the unit suites (which mock the pool), these tests execute the actual
 * SQL against the actual schema, so column drift between the migrations in
 * `db/migrations` and service queries fails here instead of in production. Historical example:
 * `SELECT id, role FROM users` survived 1900+ mocked tests after the `role`
 * column was dropped — this suite exists so that class of bug cannot recur.
 *
 * Run with: npm run test:integration
 * Requires: reachable MySQL with credentials in DB_HOST/DB_PORT/DB_USER/
 * DB_PASSWORD (privileges to CREATE/DROP the dedicated test database).
 * The suite provisions and drops `staff_scheduler_itest` on its own; it never
 * touches the configured application database.
 *
 * @author Luca Ostinelli
 */

// The app-side pool must point at the throwaway integration database. Env must
// be set before `../../config` is first required, so all app modules are
// loaded lazily inside beforeAll (static imports would hoist above this).
const ITEST_DB = process.env.ITEST_DB_NAME || 'staff_scheduler_itest';
process.env.DB_NAME = ITEST_DB;
process.env.NODE_ENV = 'test';
// This suite verifies DB integration; Redis is not its subject and the shared
// caches fall back to in-process state transparently. Disabling it here means
// the real app under test never opens an ioredis socket, so Jest exits cleanly
// instead of hanging on the client's reconnection timer. The Redis path is
// covered by cacheStore.test.ts, and the e2e job asserts the started backend
// reports redis connected against a real Redis service.
process.env.REDIS_ENABLED = 'false';

import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';
import request from 'supertest';
import type { Express } from 'express';
import { scheduleWithShiftsSchema } from '@staff-scheduler/shared';
import { migrationFiles, migrationUpSql } from '../helpers/schema';
import { icsMoment } from '../helpers/icsMoment';
import { expectErrorEnvelope, expectSuccessEnvelope } from '../helpers/openapiEnvelope';
import { totp } from '../../utils/totp';
import { SETTINGS } from '../../services/settingsRegistry';

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  dateStrings: ['DATE' as const],
};

const ADMIN_EMAIL = 'itest-admin@example.com';
const ADMIN_PASSWORD = 'itest-password-123';
const DELEGATEE_EMAIL = 'itest-delegatee@example.com';
const DELEGATEE_PASSWORD = 'itest-password-456';

let admin: mysql.Connection;
let app: Express;
let closeAppPool: () => Promise<void>;
let userId: number;
let delegateeId: number;
let shiftId: number;
let departmentId: number;
let scheduleId: number;

/** A day inside the period of the schedule `scheduleId`, which starts today and lasts four weeks. */
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
let orgUnitId: number;

const loginCookie = async (email: string, password: string): Promise<string> => {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  const setCookie = res.headers['set-cookie'];
  expect(setCookie).toBeDefined();
  return (Array.isArray(setCookie) ? setCookie : [setCookie])
    .map((c: string) => c.split(';')[0])
    .join('; ');
};

const authCookie = (): Promise<string> => loginCookie(ADMIN_EMAIL, ADMIN_PASSWORD);

beforeAll(async () => {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
  await admin.query(
    `CREATE DATABASE \`${ITEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );
  await admin.query(`USE \`${ITEST_DB}\``);
  await admin.query(migrationUpSql());
  // Modules are off on a new installation, and this suite exercises their routes.
  await admin.query('UPDATE modules SET is_enabled = TRUE');

  // Fixtures: an administrator, a department, a published schedule, one shift.
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 4);
  const [userRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO users (email, password_hash, first_name, last_name, is_active, hourly_rate)
     VALUES (?, ?, 'Itest', 'Admin', 1, 20)`,
    [ADMIN_EMAIL, passwordHash]
  );
  userId = userRes.insertId;
  await admin.query(
    `INSERT INTO user_roles (user_id, role_id)
     SELECT ?, id FROM roles WHERE name = 'Administrator'`,
    [userId]
  );
  // A second, role-less user: the target of the delegation-flow tests.
  const delegateeHash = await bcrypt.hash(DELEGATEE_PASSWORD, 4);
  const [delegateeRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
     VALUES (?, ?, 'Itest', 'Delegatee', 1)`,
    [DELEGATEE_EMAIL, delegateeHash]
  );
  delegateeId = delegateeRes.insertId;
  const [deptRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO departments (name, description, is_active) VALUES ('Itest Dept', 'integration', 1)`
  );
  departmentId = deptRes.insertId;
  const [orgRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO org_units (name, description, parent_id, manager_user_id, is_active)
     VALUES ('Itest Unit', 'integration', NULL, NULL, 1)`
  );
  orgUnitId = orgRes.insertId;
  await admin.query(
    `INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`,
    [userId, deptRes.insertId]
  );
  const [schedRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
     VALUES ('Itest Schedule', CURDATE(), CURDATE() + INTERVAL 27 DAY, ?, 'published', ?)`,
    [deptRes.insertId, userId]
  );
  const [shiftRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
     VALUES (?, ?, CURDATE() + INTERVAL 1 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
    [schedRes.insertId, deptRes.insertId]
  );
  shiftId = shiftRes.insertId;
  scheduleId = schedRes.insertId;

  // Load the app only now, with DB_NAME already pointing at the itest DB.
  const { database } = require('../../config/database');
  const { buildApp } = require('../../app');
  app = buildApp(database.getPool(), { silent: true });
  closeAppPool = () => database.close();
}, 90_000);

afterAll(async () => {
  if (closeAppPool) await closeAppPool();
  // Close any Redis client the app created, so no reconnection timer keeps
  // the process alive after the suite (belt-and-suspenders with REDIS_ENABLED
  // above). Loaded lazily to respect the env-before-config ordering.
  const { closeRedis } = require('../../config/redis') as typeof import('../../config/redis');
  await closeRedis();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
    await admin.end();
  }
}, 30_000);

describe('auth (real DB)', () => {
  it('rejects a wrong password with 401', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'wrong-password' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('LOGIN_FAILED');
    // Contract: a real error response must match the documented ApiError shape.
    expectErrorEnvelope(res.body);
  });

  it('logs in, serves an authenticated request, and revokes on logout', async () => {
    const cookie = await authCookie();

    const me = await request(app).get('/api/v1/auth/verify').set('Cookie', cookie);
    expect(me.status).toBe(200);
    // Contract: a real success response must carry the { success, data } envelope.
    expectSuccessEnvelope(me.body);
    expect(me.body.data.email).toBe(ADMIN_EMAIL);
    expect(me.body.data.permissions).toContain('assignment.manage');

    const out = await request(app).post('/api/v1/auth/refresh/logout').set('Cookie', cookie);
    expect(out.status).toBe(200);

    const afterLogout = await request(app).get('/api/v1/auth/verify').set('Cookie', cookie);
    expect(afterLogout.status).toBe(401);
  });

  // End-to-end refresh-token rotation and reuse detection against the real
  // refresh_tokens table — the security-critical path #284 introduced.
  const extractCookie = (res: request.Response, name: string): string | undefined => {
    const setCookie = res.headers['set-cookie'];
    const arr = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    return arr.map((c: string) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));
  };

  it('rotates the refresh token and detects reuse of a spent one', async () => {
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(login.status).toBe(200);
    const firstRefresh = extractCookie(login, 'refresh_token');
    expect(firstRefresh).toBeDefined();

    // A valid refresh rotates: it succeeds and returns a new refresh cookie.
    const refresh1 = await request(app).post('/api/v1/auth/refresh').set('Cookie', firstRefresh!);
    expect(refresh1.status).toBe(200);
    expect(refresh1.body.data.user.email).toBe(ADMIN_EMAIL);
    const secondRefresh = extractCookie(refresh1, 'refresh_token');
    expect(secondRefresh).toBeDefined();
    expect(secondRefresh).not.toBe(firstRefresh);

    // Replayed at once, the spent token is indistinguishable from a second tab
    // refreshing concurrently (#820): answered 409, nothing issued or revoked.
    const immediate = await request(app).post('/api/v1/auth/refresh').set('Cookie', firstRefresh!);
    expect(immediate.status).toBe(409);
    expect(immediate.body.error.code).toBe('REFRESH_SUPERSEDED');

    // Past the grace window, replaying it is reuse: it is rejected AND revokes
    // the whole family, so the legitimately-rotated second token stops working.
    await admin.query(
      'UPDATE refresh_tokens SET revoked_at = revoked_at - INTERVAL 1 MINUTE WHERE user_id = ? AND revoked_at IS NOT NULL',
      [userId]
    );
    const reuse = await request(app).post('/api/v1/auth/refresh').set('Cookie', firstRefresh!);
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('REFRESH_INVALID');

    const afterReuse = await request(app).post('/api/v1/auth/refresh').set('Cookie', secondRefresh!);
    expect(afterReuse.status).toBe(401);
  });

  it('deletes expired refresh tokens and keeps spent ones that have not expired (#1228)', async () => {
    const { database } = require('../../config/database') as typeof import('../../config/database');
    const { deleteExpiredOnce } = require('../../services/RetentionWorker') as typeof import('../../services/RetentionWorker');
    const family = '00000000-0000-4000-8000-000000001228';
    await admin.query(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at, revoked_at) VALUES
         (?, ?, 'expired', NOW() - INTERVAL 2 DAY, NULL),
         (?, ?, 'spent', NOW() + INTERVAL 2 DAY, NOW() - INTERVAL 20 DAY)`,
      [userId, family, userId, family]
    );
    await deleteExpiredOnce(database.getPool());
    const [left] = await admin.query<mysql.RowDataPacket[]>('SELECT token_hash FROM refresh_tokens WHERE family_id = ?', [family]);
    expect(left.map((row) => row.token_hash)).toEqual(['spent']);
  });
});

it('keeps few prepared statements open on a connection, whatever it is asked (#1355)', async () => {
  const { database } = require('../../config/database') as typeof import('../../config/database');
  const connection = await database.getPool().getConnection();
  try {
    // The difference, because MySQL also counts the statements it refused to prepare.
    const open = async () => {
      const [counters] = await connection.query<mysql.RowDataPacket[]>(
        "SHOW SESSION STATUS WHERE Variable_name IN ('Com_stmt_prepare', 'Com_stmt_close')"
      );
      const count = Object.fromEntries(counters.map((row) => [row.Variable_name, Number(row.Value)]));
      return count.Com_stmt_prepare - count.Com_stmt_close;
    };
    const before = await open();
    for (let i = 0; i < 120; i++) await connection.execute(`SELECT ${i} AS n`);
    expect((await open()) - before).toBeLessThanOrEqual(50);
  } finally {
    connection.release();
  }
});

describe('assignments (real DB) — regression for the users.role column drift', () => {
  it('POST /api/assignments creates an assignment end-to-end', async () => {
    const cookie = await authCookie();
    const res = await request(app)
      .post('/api/v1/assignments')
      .set('Cookie', cookie)
      .send({ shiftId, userId });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.shiftId).toBe(shiftId);

    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT status FROM shift_assignments WHERE shift_id = ? AND user_id = ?`,
      [shiftId, userId]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('pending');
  });

  it('rejects a duplicate assignment for the same shift and user', async () => {
    const cookie = await authCookie();
    const res = await request(app)
      .post('/api/v1/assignments')
      .set('Cookie', cookie)
      .send({ shiftId, userId });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

/**
 * #830: a compliance violation is the planner's answer, not a fault. It was
 * thrown as a plain Error with an ad-hoc `code`, which the error middleware
 * renders as 500 INTERNAL_ERROR with the generic message — the violated rule
 * and its explanation never reached the client.
 */
describe('assignment rule violations answer 409 with the rule (#830)', () => {
  it('refuses an assignment past the contract weekly limit with 409, the compliance code and the violations', async () => {
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES ('itest-compliance@example.com', 'x', 'Itest', 'Compliance', 1)`
    );
    const [contract] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO employment_contracts (name, max_hours_per_week) VALUES ('Itest four hours', 4)`
    );
    await admin.query(
      `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, CURDATE() - INTERVAL 30 DAY)`,
      [person.insertId, contract.insertId]
    );
    const [shift] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL 3 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [scheduleId, departmentId]
    );

    const res = await request(app)
      .post('/api/v1/assignments')
      .set('Cookie', await authCookie())
      .send({ shiftId: shift.insertId, userId: person.insertId });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COMPLIANCE_MAX_WEEKLY_HOURS');
    expect(res.body.error.message).toMatch(/Compliance violation/);
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'MAX_WEEKLY_HOURS', message: expect.any(String) })])
    );
    expectErrorEnvelope(res.body);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM shift_assignments WHERE user_id = ?`,
      [person.insertId]
    );
    expect(Number(rows[0].n)).toBe(0);
    // The refusal rolled the booking back; its record for the trend must survive.
    const [recorded] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT code FROM compliance_violations WHERE user_id = ?`,
      [person.insertId]
    );
    expect(recorded.map((r) => r.code)).toEqual(['MAX_WEEKLY_HOURS']);
  });
});

describe('delegations (real DB) — regression for the missing delegation.manage catalog entry', () => {
  let delegationId: number;

  it('lets an administrator create a delegation of their own permissions', async () => {
    const cookie = await authCookie();
    const expiresAt = '2031-12-31T18:00:00+01:00';
    const res = await request(app)
      .post('/api/v1/delegations')
      .set('Cookie', cookie)
      .send({ delegateeId, permissionCodes: ['schedule.read'], expiresAt });
    expect(res.status).toBe(201);
    expect(res.body.data.expiresAt).toBe('2031-12-31T17:00:00.000Z');
    delegationId = res.body.data.id;
  });

  it('the delegatee holds the delegated permission at authentication time', async () => {
    const cookie = await loginCookie(DELEGATEE_EMAIL, DELEGATEE_PASSWORD);
    const me = await request(app).get('/api/v1/auth/verify').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.data.permissions).toContain('schedule.read');
  });

  it('revoking the delegation removes the permission', async () => {
    const adminCookie = await authCookie();
    const del = await request(app)
      .delete(`/api/v1/delegations/${delegationId}`)
      .set('Cookie', adminCookie);
    expect(del.status).toBe(200);

    const cookie = await loginCookie(DELEGATEE_EMAIL, DELEGATEE_PASSWORD);
    const me = await request(app).get('/api/v1/auth/verify').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.data.permissions).not.toContain('schedule.read');
  });

  it('lists the delegations by the names of the people and of the org unit', async () => {
    const cookie = await authCookie();
    const send = (scopeOrgUnitId: number | null) =>
      request(app)
        .post('/api/v1/delegations')
        .set('Cookie', cookie)
        .send({ delegateeId, permissionCodes: ['schedule.read'], expiresAt: '2031-12-31T18:00:00Z', scopeOrgUnitId });
    const [forUnit, forAll] = [(await send(orgUnitId)).body.data, (await send(null)).body.data];
    const [[unit]] = await admin.query<mysql.RowDataPacket[]>('SELECT name FROM org_units WHERE id = ?', [orgUnitId]);

    const listed = await request(app).get('/api/v1/delegations').set('Cookie', cookie);
    await admin.query('DELETE FROM delegations WHERE id IN (?, ?)', [forUnit.id, forAll.id]);

    const names = { delegatorName: 'Itest Admin', delegateeName: 'Itest Delegatee' };
    expect(listed.body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: forUnit.id, ...names, scopeOrgUnitName: unit.name }),
      expect.objectContaining({ id: forAll.id, ...names, scopeOrgUnitName: null }),
    ]));
  });
});

describe('departments (real DB)', () => {
  it('gives a member the same department fields an administrator gets', async () => {
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, manager_id, org_unit_id, is_active) VALUES ('Member view', ?, ?, 1)`,
      [delegateeId, orgUnitId]
    );
    await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?), (?, ?)`, [
      delegateeId, dept.insertId, userId, dept.insertId,
    ]);

    const list = async (cookie: string) => {
      const res = await request(app).get('/api/v1/departments').set('Cookie', cookie);
      expect(res.status).toBe(200);
      return res.body.data.find((d: { id: number }) => d.id === dept.insertId);
    };
    const asAdmin = await list(await authCookie());
    const asMember = await list(await loginCookie(DELEGATEE_EMAIL, DELEGATEE_PASSWORD));
    await admin.query(`DELETE FROM departments WHERE id = ?`, [dept.insertId]);

    const expected = { managerId: delegateeId, managerName: 'Itest Delegatee', orgUnitId, employeeCount: 2 };
    expect(asAdmin).toMatchObject(expected);
    expect(asMember).toMatchObject(expected);
  });
});

describe('directory and dashboard (real DB)', () => {
  it('GET /api/users returns the seeded admin via the unscoped path', async () => {
    const cookie = await authCookie();
    const res = await request(app).get('/api/v1/users').set('Cookie', cookie);
    expect(res.status).toBe(200);
    const emails = (res.body.data as Array<{ email: string }>).map((u) => u.email);
    expect(emails).toContain(ADMIN_EMAIL);
  });

  it('GET /api/dashboard/stats executes all aggregates against the real schema', async () => {
    const cookie = await authCookie();
    const res = await request(app).get('/api/v1/dashboard/stats').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.totalEmployees).toBeGreaterThanOrEqual(1);
    expect(res.body.data.monthlyCost).not.toBeUndefined();
  });

  describe('figures of the current month for the units of a manager', () => {
    let cookie: string;
    let unitId: number;
    let department: number;
    let shiftId: number;

    const insert = async (sql: string, params: unknown[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const makeDepartment = (name: string): Promise<number> =>
      insert('INSERT INTO departments (name, is_active, org_unit_id) VALUES (?, 1, ?)', [name, unitId]);
    const makeUser = async (name: string): Promise<number> =>
      insert(
        `INSERT INTO users (email, password_hash, first_name, last_name, hourly_rate, is_active)
         VALUES (?, ?, 'Dashboard', ?, 10, 1)`,
        [`dashboard-${name}@example.com`, await bcrypt.hash('itest-dashboard-1', 4), name]
      );
    const assign = async (name: string, status: string): Promise<void> => {
      await insert('INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, ?)', [shiftId, await makeUser(name), status]);
    };
    const stats = async () => (await request(app).get('/api/v1/dashboard/stats').set('Cookie', cookie)).body.data;

    beforeAll(async () => {
      unitId = await insert(`INSERT INTO org_units (name) VALUES ('Dashboard unit')`, []);
      const manager = await makeUser('manager');
      await insert(
        `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id) SELECT ?, id, ? FROM roles WHERE name = 'Manager'`,
        [manager, unitId]
      );
      department = await makeDepartment('Dashboard ward');
      const schedule = await insert(
        `INSERT INTO schedules (name, start_date, end_date, department_id, status, published_at, created_by)
         VALUES ('Dashboard month', DATE_FORMAT(CURDATE(), '%Y-%m-01'), LAST_DAY(CURDATE()), ?, 'published', NOW(), ?)`,
        [department, manager]
      );
      const shift = (status: string): Promise<number> =>
        insert(
          `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
           VALUES (?, ?, CURDATE(), '09:00:00', '17:00:00', 3, 5, ?)`,
          [schedule, department, status]
        );
      shiftId = await shift('open');
      await shift('cancelled');
      cookie = await loginCookie('dashboard-manager@example.com', 'itest-dashboard-1');
    });

    it('counts a shift as covered only with the staff it needs (#1212)', async () => {
      await assign('one', 'completed');
      await assign('two', 'confirmed');
      await assign('gone', 'cancelled');
      const short = async () =>
        (await request(app).get('/api/v1/dashboard/attention-items').set('Cookie', cookie)).body.data.understaffedShifts;
      expect((await stats()).coverageRate).toBe(0);
      expect(await short()).toMatchObject({ count: 1, items: [{ id: shiftId, assignedStaff: 2, minStaff: 3 }] });
      await assign('three', 'pending');
      expect((await stats()).coverageRate).toBe(100);
      expect((await short()).count).toBe(0);
    });

    it('compares the cost of each department with the share of its plans in the month (#1197)', async () => {
      const lab = await makeDepartment('Dashboard lab');
      const [[year]] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT YEAR(CURDATE()) AS y, DAYOFYEAR(CONCAT(YEAR(CURDATE()), '-12-31')) AS days, DAY(LAST_DAY(CURDATE())) AS month_days`
      );
      for (const id of [department, lab]) {
        await insert(
          `INSERT INTO cost_plans (department_id, start_date, end_date, target_amount, set_by_user_id)
           SELECT ?, ?, ?, ?, id FROM users WHERE email = 'dashboard-manager@example.com'`,
          [id, `${year.y}-01-01`, `${year.y}-12-31`, 100 * year.days]
        );
      }
      const target = 100 * year.month_days;
      const { monthlyCost, monthlyCostByDepartment } = await stats();
      // Eight hours at 10 for each of the two people who worked or are confirmed.
      expect(monthlyCostByDepartment).toEqual([
        { departmentId: lab, departmentName: 'Dashboard lab', cost: 0, target },
        { departmentId: department, departmentName: 'Dashboard ward', cost: 160, target },
      ]);
      expect(monthlyCost).toBe(160);
    });
  });

  it('keeps a private field out of the vCard when it is saved again (#1186)', async () => {
    const cookie = await authCookie();
    const profile = `/api/v1/directory/users/${userId}`;
    const save = (field: object) =>
      request(app).put(`${profile}/fields`).set('Cookie', cookie).send({ fields: [field] });

    expect((await save({ key: 'locker', value: 'first-value', isPublic: false })).status).toBe(200);
    expect((await save({ key: 'locker', value: 'second-value' })).status).toBe(400);
    const saved = await save({ key: 'locker', value: 'second-value', isPublic: false });
    expect(saved.body.data.fields).toContainEqual({ key: 'locker', value: 'second-value', isPublic: false });
    expect((await request(app).get(`${profile}/vcard`).set('Cookie', cookie)).text).not.toContain('second-value');

    await save({ key: 'locker', value: 'second-value', isPublic: true });
    expect((await request(app).get(`${profile}/vcard`).set('Cookie', cookie)).text).toContain('X-LOCKER:second-value');
  });
});

/**
 * Every GET that needs no fixture, executed against the real schema.
 *
 * WHY A SWEEP RATHER THAN PER-ENDPOINT TESTS: the mocked unit suites assert
 * that a service composes a particular SQL string, not that MySQL accepts it.
 * That is how `SELECT id, role FROM users` survived 1900+ mocked tests after
 * the `role` column was dropped — the failure mode this file was created for.
 * Before this sweep the suite covered eight of the API's 222 endpoints, so the
 * guarantee held for a fraction of the SQL in the system.
 *
 * The assertion is deliberately weak — any status below 500 — because the
 * subject is not the response body but whether the statement runs at all. An
 * unknown column, a bad JOIN or a violated constraint surfaces as a 500 here;
 * a 200, a 403 or a 404 all mean MySQL understood the query. Anything stronger
 * would need per-endpoint fixtures and would make the sweep expensive to keep
 * green for no extra protection against this class.
 */
describe('every fixture-free GET runs against the real schema', () => {
  const ENDPOINTS = [
    '/approval-workflows',
    '/assignments',
    '/attendance',
    '/audit-logs',
    '/audit-logs/export',
    '/dashboard/stats',
    '/delegations',
    '/departments',
    '/directory/me',
    '/employees',
    '/employment-contracts',
    '/employee-pairings',
    '/timeline?from=2033-04-01&to=2033-04-07',
    '/timeline/sources',
    '/skills',
    '/skills?activeOnly=true',
    '/modules',
    '/modules/enabled',
    '/notifications',
    '/notifications/unread-count',
    '/on-call/me',
    '/on-call/periods',
    '/org/loans',
    '/org/manager-chain',
    '/org/units',
    '/org/units/tree',
    '/pending-approvals',
    '/pending-approvals/count',
    '/permissions',
    '/policies',
    '/policies/exceptions',
    '/preferences/me',
    '/preferences/me/limits',
    '/preferences/me/shifts',
    '/responsibility-rules',
    '/responsibility-rules/matrix',
    '/responsibility-rules/my-responsibilities',
    '/responsibility-rules/options',
    '/roles',
    '/schedules',
    '/settings',
    '/settings/currency',
    '/shift-swap',
    '/shifts',
    '/shifts/open',
    '/shifts/templates',
    '/system/info',
    '/time-off',
    '/time-off/unavailability',
    '/users',
  ];

  it.each(ENDPOINTS)('GET %s does not fail on the SQL', async (endpoint) => {
    const cookie = await authCookie();
    const res = await request(app).get(`/api/v1${endpoint}`).set('Cookie', cookie);
    // Surface the error envelope: a bare "expected < 500, received 500" says
    // nothing about which column or join is wrong, which is the whole point.
    expect({ endpoint, status: res.status, error: res.body?.error }).toMatchObject({
      status: expect.any(Number),
    });
    if (res.status >= 500) {
      throw new Error(
        `GET /api${endpoint} returned ${res.status}: ${JSON.stringify(res.body?.error ?? res.body)}`
      );
    }
  });

  // The reporting endpoints require a date range, so they are swept separately
  // rather than excluded — their SQL is among the most join-heavy in the app.
  it.each(['/reports/hours-worked', '/reports/cost-by-department'])(
    'GET %s does not fail on the SQL',
    async (endpoint) => {
      const cookie = await authCookie();
      const res = await request(app)
        .get(`/api/v1${endpoint}?startDate=2020-01-01&endDate=2030-12-31`)
        .set('Cookie', cookie);
      if (res.status >= 500) {
        throw new Error(
          `GET /api${endpoint} returned ${res.status}: ${JSON.stringify(res.body?.error ?? res.body)}`
        );
      }
    }
  );
});

describe('approval workflows', () => {
  it('can each be saved back unchanged, whatever scope the seeds use (#1004)', async () => {
    const cookie = await authCookie();
    const list = async () => (await request(app).get('/api/v1/approval-workflows').set('Cookie', cookie)).body.data;
    const comparable = (workflows: Array<{ changeType: string; steps: Array<Record<string, unknown>> }>) =>
      workflows.map(({ changeType, steps }) => ({ changeType, steps: steps.map((s) => ({ ...s, id: null })) }));

    const before = await list();
    expect(before.length).toBeGreaterThan(0);
    for (const { id, steps } of before) {
      await request(app).put(`/api/v1/approval-workflows/${id}`).set('Cookie', cookie).send({ steps }).expect(200);
    }
    expect(comparable(await list())).toEqual(comparable(before));
  });

  it('can be deleted and created again, keeping the permission a responsibility rule is looked up by', async () => {
    const cookie = await authCookie();
    const { body } = await request(app).get('/api/v1/approval-workflows/Policy.Exception').set('Cookie', cookie).expect(200);
    const { id, changeType, steps } = body.data;
    const recreate = async (previousId: number, newSteps: unknown[]) => {
      await request(app).delete(`/api/v1/approval-workflows/${previousId}`).set('Cookie', cookie).expect(200);
      const res = await request(app).post('/api/v1/approval-workflows').set('Cookie', cookie).send({ changeType, steps: newSteps });
      expect(res.status).toBe(201);
      return res.body.data;
    };

    const step = { stepOrder: 1, approverScope: 'responsibility_rule', approverPermissionCode: 'policy.approve' };
    const created = await recreate(id, [step]);
    expect(created.steps).toEqual([expect.objectContaining(step)]);
    await recreate(created.id, steps);
  });
});

/**
 * Mutations, executed against the real schema.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE GET SWEEP: the GET sweep proved its worth
 * immediately — four listings had been returning 500 in every deployment
 * because a mocked pool cannot tell a composed SQL string from one MySQL will
 * accept. Writes are where the remaining risk sits, and it is a different kind:
 * INSERT and UPDATE are what violate foreign keys, CHECK constraints, NOT NULL
 * columns and unique indexes, none of which a mock models at all.
 *
 * WHY THE BODIES ARE REAL RATHER THAN GENERATED: a sweep that sends an invalid
 * body gets a 400 from the validation middleware and never reaches the
 * database, so it would assert nothing while appearing to cover the endpoint.
 * Each payload below is built from the suite's fixtures precisely so the
 * statement runs.
 *
 * The assertion stays "below 500" for the same reason as the GET sweep: a 201,
 * a 403 and a 409 all mean MySQL executed the statement and the application
 * decided the outcome. Only a 500 means the query itself was wrong.
 */
describe('mutations run against the real schema', () => {
  const unique = (prefix: string): string => `${prefix}-${Date.now()}-${Math.floor(process.hrtime()[1] / 1000)}`;

  /**
   * Bodies are thunks, not literals. `it.each` evaluates its table when the
   * module is collected — before `beforeAll` has inserted the fixtures — so a
   * literal referencing `departmentId` captured `undefined` and the request was
   * rejected by validation before reaching any SQL. That is exactly the silent
   * non-coverage the 400 assertion below exists to catch, and it caught it.
   */
  const cases = (): Array<{
    name: string;
    method: 'post' | 'put' | 'patch';
    path: string;
    body?: () => Record<string, unknown>;
  }> => [
    { name: 'POST /departments', method: 'post', path: '/departments', body: () => ({ name: unique('Dept') }) },
    { name: 'POST /org/units', method: 'post', path: '/org/units', body: () => ({ name: unique('Unit') }) },
    { name: 'POST /roles', method: 'post', path: '/roles', body: () => ({ name: unique('Role') }) },
    {
      name: 'POST /users',
      method: 'post',
      path: '/users',
      body: () => ({
        email: `${unique('user')}@example.com`,
        password: 'Password1!',
        firstName: 'Sweep',
        lastName: 'User',
        orgUnitId,
      }),
    },
    {
      name: 'POST /employees',
      method: 'post',
      path: '/employees',
      body: () => ({
        email: `${unique('emp')}@example.com`,
        password: 'Password1!',
        firstName: 'Sweep',
        lastName: 'Employee',
        departmentIds: [departmentId],
        orgUnitId,
      }),
    },
    {
      name: 'POST /schedules',
      method: 'post',
      path: '/schedules',
      body: () => ({
        name: unique('Schedule'),
        startDate: '2030-01-01',
        endDate: '2030-01-28',
        departmentId,
      }),
    },
    {
      name: 'POST /shifts',
      method: 'post',
      path: '/shifts',
      body: () => ({
        scheduleId,
        departmentId,
        date: inDays(20),
        startTime: '09:00',
        endTime: '17:00',
        minStaff: 1,
        maxStaff: 3,
      }),
    },
    {
      name: 'POST /shifts/templates',
      method: 'post',
      path: '/shifts/templates',
      body: () => ({
        name: unique('Template'),
        departmentId,
        startTime: '09:00',
        endTime: '17:00',
        minStaff: 1,
        maxStaff: 3,
      }),
    },
    {
      name: 'POST /assignments',
      method: 'post',
      path: '/assignments',
      body: () => ({ shiftId, userId: delegateeId }),
    },
    {
      name: 'POST /time-off',
      method: 'post',
      path: '/time-off',
      body: () => ({ startDate: '2030-02-01', endDate: '2030-02-03', type: 'vacation' }),
    },
    {
      name: 'POST /on-call/periods',
      method: 'post',
      path: '/on-call/periods',
      body: () => ({ departmentId, date: '2030-03-01', startTime: '18:00', endTime: '23:00' }),
    },
    {
      name: 'POST /policies',
      method: 'post',
      path: '/policies',
      body: () => ({ scopeType: 'schedule', scopeId: 999999, policyKey: 'skill_required', policyValue: { skillIds: [1] } }),
    },
    {
      name: 'POST /responsibility-rules',
      method: 'post',
      path: '/responsibility-rules',
      body: () => ({
        subjectType: 'department',
        subjectId: departmentId,
        permissionCode: 'schedule.read',
        responsibleOrgUnitId: orgUnitId,
      }),
    },
    {
      name: 'POST /policies/validate/assignment',
      method: 'post',
      path: '/policies/validate/assignment',
      body: () => ({ shiftId, userId: delegateeId }),
    },
    { name: 'POST /calendar/token', method: 'post', path: '/calendar/token' },
    { name: 'POST /attendance/clock-in', method: 'post', path: '/attendance/clock-in', body: () => ({}) },
    { name: 'PATCH /notifications/read-all', method: 'patch', path: '/notifications/read-all' },
    { name: 'PUT /preferences/me', method: 'put', path: '/preferences/me', body: () => ({ maxHoursPerWeek: 40 }) },
    { name: 'PUT /settings/currency', method: 'put', path: '/settings/currency', body: () => ({ currency: 'EUR' }) },
  ];

  it.each(cases().map((c) => [c.name, c] as const))('%s does not fail on the SQL', async (_name, testCase) => {
    const cookie = await authCookie();
    const req = request(app)[testCase.method](`/api/v1${testCase.path}`).set('Cookie', cookie);
    const res = await (testCase.body === undefined ? req : req.send(testCase.body()));

    if (res.status >= 500) {
      throw new Error(
        `${testCase.method.toUpperCase()} /api${testCase.path} returned ${res.status}: ` +
          JSON.stringify(res.body?.error ?? res.body)
      );
    }
    // A 400 means the body never reached the database, so the case would be
    // covering nothing — that is a defect in the fixture, not in the endpoint.
    expect({ endpoint: testCase.name, status: res.status, error: res.body?.error }).not.toMatchObject({
      status: 400,
    });
  });
});

/**
 * PUT / PATCH / DELETE against the real schema, on real rows.
 *
 * WHY A SEPARATE BLOCK FROM THE POST SWEEP: the fixture-free sweeps could pass a
 * body with no path parameter. UPDATE and DELETE need a row that exists — a
 * bogus id would short-circuit at the handler's existence check and never reach
 * the mutation SQL, which is the SQL this is here to exercise. So each case
 * creates its own disposable row through the admin connection (independent of
 * the API under test) and then drives the endpoint against that id.
 *
 * Disposable rather than shared: a DELETE case must not remove a row a later
 * case depends on, and an UPDATE must not leave shared state a later assertion
 * reads. Every case is self-contained, so the block is order-independent.
 *
 * The assertion is the same "below 500" as the sweeps: a 200, a 403, a 404 and
 * a 409 all mean MySQL executed the statement and the application decided the
 * outcome. Only a 500 means the query itself was wrong. A 400 also fails the
 * case — it means validation rejected the body and no SQL ran, so the fixture
 * is wrong rather than the endpoint.
 */
describe('path-parameter mutations run against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  // Each factory INSERTs one row and returns its id, using the admin connection
  // so setup never depends on the code under test.
  const make = {
    async department(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO departments (name, is_active) VALUES (?, 1)`,
        [`d-${tag()}`]
      );
      return r.insertId;
    },
    async role(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO roles (name, is_system) VALUES (?, 0)`,
        [`r-${tag()}`]
      );
      return r.insertId;
    },
    async orgUnit(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO org_units (name, is_active) VALUES (?, 1)`,
        [`u-${tag()}`]
      );
      return r.insertId;
    },
    async user(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
         VALUES (?, 'x', 'Disp', 'User', 1)`,
        [`disp-${tag()}@example.com`]
      );
      return r.insertId;
    },
    async schedule(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
         VALUES (?, CURDATE(), CURDATE() + INTERVAL 7 DAY, ?, 'draft', ?)`,
        [`s-${tag()}`, departmentId, userId]
      );
      return r.insertId;
    },
    async shift(schedule: number): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, CURDATE() + INTERVAL 2 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
        [schedule, departmentId]
      );
      return r.insertId;
    },
    async assignment(shift: number, user: number): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`,
        [shift, user]
      );
      return r.insertId;
    },
    async template(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shift_templates (name, department_id, start_time, end_time, min_staff, max_staff, is_active)
         VALUES (?, ?, '09:00:00', '17:00:00', 1, 3, 1)`,
        [`t-${tag()}`, departmentId]
      );
      return r.insertId;
    },
    async onCallPeriod(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO on_call_periods (department_id, date, start_time, end_time)
         VALUES (?, CURDATE() + INTERVAL 3 DAY, '18:00:00', '23:00:00')`,
        [departmentId]
      );
      return r.insertId;
    },
    async policy(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO policies (scope_type, scope_id, policy_key, policy_value, imposed_by_user_id, is_active)
         VALUES ('global', NULL, ?, '1', ?, 1)`,
        [`pk-${tag()}`, userId]
      );
      return r.insertId;
    },
    async responsibilityRule(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO responsibility_rules (subject_type, subject_id, permission_code, responsible_org_unit_id, is_active)
         VALUES ('department', ?, 'schedule.read', ?, 1)`,
        [departmentId, orgUnitId]
      );
      return r.insertId;
    },
    async approvalWorkflow(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO approval_workflows (change_type) VALUES (?)`,
        [`ct-${tag()}`.slice(0, 40)]
      );
      return r.insertId;
    },
    async skill(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO skills (name, is_active) VALUES (?, 1)`,
        [`sk-${tag()}`]
      );
      return r.insertId;
    },
    async attendanceRecord(): Promise<number> {
      // An open (not clocked-out) record for the admin, so clock-out and the
      // approve/reject actions have a real row to act on. shift_assignment_id
      // is nullable, so no shift fixture is needed. A user holds at most one
      // open record (#851), so close whatever an earlier case left open.
      await admin.query(
        `UPDATE attendance_records SET clock_out = clock_in WHERE user_id = ? AND clock_out IS NULL`,
        [userId]
      );
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO attendance_records (user_id, clock_in, status)
         VALUES (?, NOW(), 'pending')`,
        [userId]
      );
      return r.insertId;
    },
    async notification(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO notifications (user_id, type, title, is_read) VALUES (?, 'info', 'disp', 0)`,
        [userId]
      );
      return r.insertId;
    },
    async delegation(): Promise<number> {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO delegations (delegator_id, delegatee_id, permission_codes, expires_at, is_active)
         VALUES (?, ?, '["schedule.read"]', CURDATE() + INTERVAL 30 DAY, 1)`,
        [userId, delegateeId]
      );
      return r.insertId;
    },
  };

  interface Case {
    name: string;
    method: 'put' | 'patch' | 'delete' | 'post';
    setup: () => Promise<{ path: string; body?: Record<string, unknown> }>;
  }

  const cases: Case[] = [
    // Departments
    { name: 'PUT /departments/:id', method: 'put', setup: async () => ({ path: `/departments/${await make.department()}`, body: { name: `d-${tag()}` } }) },
    { name: 'DELETE /departments/:id', method: 'delete', setup: async () => ({ path: `/departments/${await make.department()}` }) },
    // Roles
    { name: 'PUT /roles/:id', method: 'put', setup: async () => ({ path: `/roles/${await make.role()}`, body: { name: `r-${tag()}` } }) },
    { name: 'DELETE /roles/:id', method: 'delete', setup: async () => ({ path: `/roles/${await make.role()}` }) },
    // Org units
    { name: 'PUT /org/units/:id', method: 'put', setup: async () => ({ path: `/org/units/${await make.orgUnit()}`, body: { name: `u-${tag()}` } }) },
    { name: 'DELETE /org/units/:id', method: 'delete', setup: async () => ({ path: `/org/units/${await make.orgUnit()}` }) },
    // Users
    { name: 'PUT /users/:id', method: 'put', setup: async () => ({ path: `/users/${await make.user()}`, body: { firstName: 'Renamed' } }) },
    { name: 'DELETE /users/:id', method: 'delete', setup: async () => ({ path: `/users/${await make.user()}` }) },
    // Employees (users)
    { name: 'PUT /employees/:id', method: 'put', setup: async () => ({ path: `/employees/${await make.user()}`, body: { firstName: 'Renamed' } }) },
    { name: 'DELETE /employees/:id', method: 'delete', setup: async () => ({ path: `/employees/${await make.user()}` }) },
    // Schedules
    { name: 'PUT /schedules/:id', method: 'put', setup: async () => ({ path: `/schedules/${await make.schedule()}`, body: { name: `s-${tag()}` } }) },
    { name: 'DELETE /schedules/:id', method: 'delete', setup: async () => ({ path: `/schedules/${await make.schedule()}` }) },
    { name: 'PATCH /schedules/:id/publish', method: 'patch', setup: async () => ({ path: `/schedules/${await make.schedule()}/publish` }) },
    { name: 'PATCH /schedules/:id/archive', method: 'patch', setup: async () => ({ path: `/schedules/${await make.schedule()}/archive` }) },
    // Shifts
    { name: 'PUT /shifts/:id', method: 'put', setup: async () => { const s = await make.schedule(); return { path: `/shifts/${await make.shift(s)}`, body: { minStaff: 2 } }; } },
    { name: 'DELETE /shifts/:id', method: 'delete', setup: async () => { const s = await make.schedule(); return { path: `/shifts/${await make.shift(s)}` }; } },
    // Shift templates
    { name: 'PUT /shifts/templates/:id', method: 'put', setup: async () => ({ path: `/shifts/templates/${await make.template()}`, body: { minStaff: 2 } }) },
    { name: 'DELETE /shifts/templates/:id', method: 'delete', setup: async () => ({ path: `/shifts/templates/${await make.template()}` }) },
    // Assignments
    { name: 'PUT /assignments/:id', method: 'put', setup: async () => { const s = await make.schedule(); const sh = await make.shift(s); return { path: `/assignments/${await make.assignment(sh, delegateeId)}`, body: { notes: 'Bring keys' } }; } },
    { name: 'PATCH /assignments/:id/confirm', method: 'patch', setup: async () => { const s = await make.schedule(); const sh = await make.shift(s); return { path: `/assignments/${await make.assignment(sh, delegateeId)}/confirm` }; } },
    { name: 'PATCH /assignments/:id/decline', method: 'patch', setup: async () => { const s = await make.schedule(); const sh = await make.shift(s); return { path: `/assignments/${await make.assignment(sh, delegateeId)}/decline` }; } },
    { name: 'PATCH /assignments/:id/complete', method: 'patch', setup: async () => { const s = await make.schedule(); const sh = await make.shift(s); return { path: `/assignments/${await make.assignment(sh, delegateeId)}/complete` }; } },
    { name: 'DELETE /assignments/:id', method: 'delete', setup: async () => { const s = await make.schedule(); const sh = await make.shift(s); return { path: `/assignments/${await make.assignment(sh, delegateeId)}` }; } },
    // On-call
    { name: 'PUT /on-call/periods/:id', method: 'put', setup: async () => ({ path: `/on-call/periods/${await make.onCallPeriod()}`, body: { notes: 'x' } }) },
    { name: 'DELETE /on-call/periods/:id', method: 'delete', setup: async () => ({ path: `/on-call/periods/${await make.onCallPeriod()}` }) },
    // Policies
    { name: 'PUT /policies/:id', method: 'put', setup: async () => ({ path: `/policies/${await make.policy()}`, body: { isActive: false } }) },
    { name: 'DELETE /policies/:id', method: 'delete', setup: async () => ({ path: `/policies/${await make.policy()}` }) },
    // Responsibility rules
    { name: 'PUT /responsibility-rules/:id', method: 'put', setup: async () => ({ path: `/responsibility-rules/${await make.responsibilityRule()}`, body: { isActive: false } }) },
    { name: 'DELETE /responsibility-rules/:id', method: 'delete', setup: async () => ({ path: `/responsibility-rules/${await make.responsibilityRule()}` }) },
    // Approval workflows
    { name: 'DELETE /approval-workflows/:id', method: 'delete', setup: async () => ({ path: `/approval-workflows/${await make.approvalWorkflow()}` }) },
    // Notifications
    { name: 'PATCH /notifications/:id/read', method: 'patch', setup: async () => ({ path: `/notifications/${await make.notification()}/read` }) },
    // Delegations
    { name: 'DELETE /delegations/:id', method: 'delete', setup: async () => ({ path: `/delegations/${await make.delegation()}` }) },
    // Preferences
    { name: 'PUT /preferences/:userId', method: 'put', setup: async () => ({ path: `/preferences/${await make.user()}`, body: { maxHoursPerWeek: 40 } }) },
    // Settings
    { name: 'PUT /settings/:category/:key', method: 'put', setup: async () => ({ path: `/settings/scheduling/max_hours_week`, body: { value: '40' } }) },
    // Modules
    { name: 'PUT /modules/:code', method: 'put', setup: async () => ({ path: `/modules/on_call`, body: { isEnabled: true } }) },
    // Employee skills
    { name: 'POST /employees/:id/skills', method: 'post' as const, setup: async () => ({ path: `/employees/${await make.user()}/skills`, body: { skillId: await make.skill(), proficiencyLevel: 3 } }) },
    { name: 'DELETE /employees/:id/skills/:skillId', method: 'delete', setup: async () => {
      const u = await make.user(); const sk = await make.skill();
      await admin.query(`INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, 3)`, [u, sk]);
      return { path: `/employees/${u}/skills/${sk}` };
    } },
    // Directory fields
    { name: 'PUT /directory/users/:id/fields', method: 'put', setup: async () => ({ path: `/directory/users/${await make.user()}/fields`, body: { fields: [{ key: 'nickname', value: 'itest', isPublic: false }] } }) },
    { name: 'DELETE /directory/users/:id/fields/:key', method: 'delete', setup: async () => {
      const u = await make.user();
      await admin.query(`INSERT INTO user_custom_fields (user_id, field_key, field_value, is_public) VALUES (?, 'nickname', 'x', 1)`, [u]);
      return { path: `/directory/users/${u}/fields/nickname` };
    } },
    // Settings reset
    { name: 'POST /settings/:category/:key/reset', method: 'post' as const, setup: async () => ({ path: `/settings/scheduling/max_hours_week/reset` }) },
    // Bulk operations
    { name: 'POST /roles/bulk-assign', method: 'post' as const, setup: async () => ({ path: `/roles/bulk-assign`, body: { roleId: await make.role(), userIds: [await make.user()] } }) },
    { name: 'POST /responsibility-rules/bulk', method: 'post' as const, setup: async () => ({ path: `/responsibility-rules/bulk`, body: { subjectType: 'department', subjectIds: [departmentId], permissionCodes: ['schedule.read'], responsibleOrgUnitId: orgUnitId } }) },
    { name: 'POST /assignments/bulk', method: 'post' as const, setup: async () => { const s = await make.schedule(); const sh = await make.shift(s); return { path: `/assignments/bulk`, body: { assignments: [{ shiftId: sh, userId: delegateeId }] } }; } },
    // On-call assignment
    { name: 'POST /on-call/periods/:id/assign', method: 'post' as const, setup: async () => ({ path: `/on-call/periods/${await make.onCallPeriod()}/assign`, body: { userId: delegateeId } }) },
    { name: 'DELETE /on-call/periods/:id/assign/:userId', method: 'delete', setup: async () => {
      const per = await make.onCallPeriod();
      await admin.query(`INSERT INTO on_call_assignments (period_id, user_id) VALUES (?, ?)`, [per, delegateeId]);
      return { path: `/on-call/periods/${per}/assign/${delegateeId}` };
    } },
    // Schedule duplicate / optimization clear
    { name: 'POST /schedules/:id/duplicate', method: 'post' as const, setup: async () => ({ path: `/schedules/${await make.schedule()}/duplicate`, body: { name: `dup-${tag()}`, startDate: '2032-01-01', endDate: '2032-01-07' } }) },
    { name: 'DELETE /schedules/:id/optimization', method: 'delete', setup: async () => ({ path: `/schedules/${await make.schedule()}/optimization` }) },
    // Global actions
    { name: 'POST /approval-workflows/escalate', method: 'post' as const, setup: async () => ({ path: `/approval-workflows/escalate` }) },
    { name: 'POST /calendar/token/rotate', method: 'post' as const, setup: async () => ({ path: `/calendar/token/rotate` }) },
    // Attendance
    { name: 'POST /attendance/:id/clock-out', method: 'post' as const, setup: async () => ({ path: `/attendance/${await make.attendanceRecord()}/clock-out`, body: {} }) },
    { name: 'POST /attendance/:id/approve', method: 'post' as const, setup: async () => ({ path: `/attendance/${await make.attendanceRecord()}/approve`, body: {} }) },
    { name: 'POST /attendance/:id/reject', method: 'post' as const, setup: async () => ({ path: `/attendance/${await make.attendanceRecord()}/reject`, body: {} }) },
    // Join-table membership: distinct INSERT/DELETE SQL with cheap fixtures.
    { name: 'POST /departments/:id/users', method: 'post' as const, setup: async () => ({ path: `/departments/${departmentId}/users`, body: { userId: await make.user() } }) },
    { name: 'DELETE /departments/:id/users/:userId', method: 'delete', setup: async () => {
      const u = await make.user();
      await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`, [u, departmentId]);
      return { path: `/departments/${departmentId}/users/${u}` };
    } },
    { name: 'POST /org/units/:id/members', method: 'post' as const, setup: async () => ({ path: `/org/units/${orgUnitId}/members`, body: { userId: await make.user() } }) },
    { name: 'DELETE /org/units/:id/members/:userId', method: 'delete', setup: async () => {
      const u = await make.user();
      await admin.query(`INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 0)`, [u, orgUnitId]);
      return { path: `/org/units/${orgUnitId}/members/${u}` };
    } },
    { name: 'PATCH /org/units/:id/members/:userId/primary', method: 'patch', setup: async () => {
      const u = await make.user();
      await admin.query(`INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 0)`, [u, orgUnitId]);
      return { path: `/org/units/${orgUnitId}/members/${u}/primary` };
    } },
    { name: 'POST /roles/users/:userId', method: 'post' as const, setup: async () => ({ path: `/roles/users/${await make.user()}`, body: { roleId: await make.role() } }) },
    { name: 'DELETE /roles/users/:userId/:roleId', method: 'delete', setup: async () => {
      const u = await make.user();
      const role = await make.role();
      await admin.query(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [u, role]);
      return { path: `/roles/users/${u}/${role}` };
    } },
  ];

  it.each(cases.map((c) => [c.name, c] as const))('%s does not fail on the SQL', async (_name, testCase) => {
    const cookie = await authCookie();
    const { path: reqPath, body } = await testCase.setup();
    const req = request(app)[testCase.method](`/api/v1${reqPath}`).set('Cookie', cookie);
    const res = await (body === undefined ? req : req.send(body));

    if (res.status >= 500) {
      throw new Error(
        `${testCase.method.toUpperCase()} /api${reqPath} returned ${res.status}: ` +
          JSON.stringify(res.body?.error ?? res.body)
      );
    }
    expect({ endpoint: testCase.name, status: res.status, error: res.body?.error }).not.toMatchObject({
      status: 400,
    });
  });
});


/**
 * Workflow actions (approve / reject / cancel / apply) against the real schema.
 *
 * WHY FILE THROUGH THE API RATHER THAN INSERT THE ROW: these actions read
 * across pending_approvals and the request table with joins, and an
 * approve/reject reaches an UPDATE only when the request is in a decidable
 * state. Hand-inserting a pending_approvals row would mean reproducing the
 * workflow/step wiring the filing path builds — brittle, and it would not
 * exercise that filing SQL. Filing through the endpoint creates the request in
 * its real state and, as a bonus, runs the filing INSERTs against the real
 * schema too.
 *
 * WHY <500 IS STILL THE BAR: a cancel by the owner reaches its UPDATE; an
 * approve with no pending-approval row returns 409, but the join-heavy read SQL
 * has already run, which is the schema-drift risk this exists to catch. Both
 * are the application deciding on a statement MySQL executed. Only a 500 means
 * the query itself was wrong.
 *
 * The pending-approvals/:id/* endpoints are deliberately not here: they need a
 * pending_approval routed to the actor, which needs an approval
 * workflow configured — a per-domain fixture rather than a filing call, tracked in the
 * #419 follow-up.
 */
describe('workflow actions run against the real schema', () => {
  let secondOrgUnit: number;
  const stamp = (): string => `${Date.now()}${process.hrtime()[1]}`;

  beforeAll(async () => {
    // The seeded approval workflows for TimeOff.Request and Loan.Request use
    // the `unit_manager` scope, so filing refuses (409) unless the requester
    // has a primary org unit whose manager can decide. Wire that here: the
    // admin manages orgUnitId and belongs to it primarily, and the loan's
    // target unit gets a manager too. Without this the fixture is undecidable,
    // which is a fixture gap — the app's guard against it is correct — not a
    // schema defect, which is what the `file` helper's loud failure showed.
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO org_units (name, manager_user_id, is_active) VALUES (?, ?, 1)`,
      [`wf-unit-${stamp()}`, userId]
    );
    secondOrgUnit = r.insertId;
    // The admin decides their own requests here, so none may be approved at filing.
    await admin.query('UPDATE approval_steps SET auto_approve_for_owner = 0');
    await admin.query(`UPDATE org_units SET manager_user_id = ? WHERE id = ?`, [userId, orgUnitId]);
    await admin.query(
      `INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE is_primary = 1`,
      [userId, orgUnitId]
    );
    await admin.query(
      `INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE is_primary = 1`,
      [delegateeId, orgUnitId]
    );
  });

  /** Files a request through its endpoint and returns the created id. */
  const file = async (path: string, body: Record<string, unknown>): Promise<number> => {
    const cookie = await authCookie();
    const res = await request(app).post(`/api/v1${path}`).set('Cookie', cookie).send(body);
    if (res.status >= 400) {
      throw new Error(`filing ${path} failed with ${res.status}: ${JSON.stringify(res.body?.error ?? res.body)}`);
    }
    const id = res.body?.data?.id;
    if (typeof id !== 'number') {
      throw new Error(`filing ${path} returned no numeric id: ${JSON.stringify(res.body)}`);
    }
    return id;
  };

  const fileTimeOff = (): Promise<number> =>
    file('/time-off', { startDate: '2031-01-01', endDate: '2031-01-03', type: 'vacation' });
  /** On a schedule of its own: the policy stays, and would refuse every later assignment on a shared one. */
  const filePolicyException = async (): Promise<number> => {
    const insert = async (sql: string, params: (string | number)[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const scheduleId = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2031-03-01', '2031-03-07', ?, 'draft', ?)`,
      [`locked-${stamp()}`, departmentId, userId]
    );
    const shiftId = await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff)
       VALUES (?, ?, '2031-03-01', '09:00', '17:00', 1, 1)`,
      [scheduleId, departmentId]
    );
    const policyId = await file('/policies', {
      scopeType: 'schedule',
      scopeId: scheduleId,
      policyKey: 'manual_assignment_locked',
      policyValue: {},
    });
    return file('/policies/exceptions', { policyId, shiftId, userId: delegateeId });
  };
  const fileLoan = (): Promise<number> =>
    file('/org/loans', {
      userId: delegateeId,
      fromOrgUnitId: orgUnitId,
      toOrgUnitId: secondOrgUnit,
      startDate: '2031-02-01',
      endDate: '2031-02-28',
    });

  interface WfCase {
    name: string;
    action: (id: number) => Promise<request.Response>;
    file: () => Promise<number>;
  }

  const post = (path: string, body?: Record<string, unknown>) => async () => {
    const cookie = await authCookie();
    const req = request(app).post(`/api/v1${path}`).set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
  };

  const wfCases: WfCase[] = [
    { name: 'POST /time-off/:id/approve', file: fileTimeOff, action: (id) => post(`/time-off/${id}/approve`, {})() },
    { name: 'POST /time-off/:id/reject', file: fileTimeOff, action: (id) => post(`/time-off/${id}/reject`, {})() },
    { name: 'POST /time-off/:id/cancel', file: fileTimeOff, action: (id) => post(`/time-off/${id}/cancel`)() },
    { name: 'POST /policies/exceptions/:id/approve', file: filePolicyException, action: (id) => post(`/policies/exceptions/${id}/approve`, {})() },
    { name: 'POST /policies/exceptions/:id/reject', file: filePolicyException, action: (id) => post(`/policies/exceptions/${id}/reject`, {})() },
    { name: 'POST /policies/exceptions/:id/cancel', file: filePolicyException, action: (id) => post(`/policies/exceptions/${id}/cancel`)() },
    { name: 'POST /org/loans/:id/approve', file: fileLoan, action: (id) => post(`/org/loans/${id}/approve`, {})() },
    { name: 'POST /org/loans/:id/reject', file: fileLoan, action: (id) => post(`/org/loans/${id}/reject`, {})() },
    { name: 'POST /org/loans/:id/cancel', file: fileLoan, action: (id) => post(`/org/loans/${id}/cancel`)() },
  ];

  /**
   * Files a time-off request and returns the id of the pending_approval it
   * created — now that the admin manages orgUnitId, the seeded TimeOff.Request
   * workflow routes the first step to the admin, so a real pending_approval
   * exists to act on. Read straight from the table via the admin connection so
   * the id is deterministic rather than scraped from a list response.
   */
  const filePendingApproval = async (): Promise<number> => {
    const requestId = await fileTimeOff();
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id FROM pending_approvals WHERE time_off_request_id = ? AND status = 'pending' LIMIT 1`,
      [requestId]
    );
    if (rows.length === 0) {
      throw new Error(`no pending_approval created for time_off_request ${requestId}`);
    }
    return rows[0].id as number;
  };

  /**
   * A structure-assigned pending approval: `keep`, `open-to-structure` and
   * `delegate` are reassignment actions a structure head takes, so they
   * require `assigned_to_org_unit_id` set and reject (400) a decision routed to
   * a single user — which is what the seeded TimeOff.Request step produces.
   * Reassign the created row to orgUnitId, whose manager is the admin, so the
   * precondition holds and the reassignment SQL runs.
   */
  const fileStructurePendingApproval = async (): Promise<number> => {
    const id = await filePendingApproval();
    await admin.query(
      `UPDATE pending_approvals SET assigned_to_user_id = NULL, assigned_to_org_unit_id = ? WHERE id = ?`,
      [orgUnitId, id]
    );
    return id;
  };

  const pendingCases: WfCase[] = [
    { name: 'POST /pending-approvals/:id/approve', file: filePendingApproval, action: (id) => post(`/pending-approvals/${id}/approve`, {})() },
    { name: 'POST /pending-approvals/:id/reject', file: filePendingApproval, action: (id) => post(`/pending-approvals/${id}/reject`, {})() },
    { name: 'POST /pending-approvals/:id/keep', file: fileStructurePendingApproval, action: (id) => post(`/pending-approvals/${id}/keep`)() },
    { name: 'POST /pending-approvals/:id/open-to-structure', file: fileStructurePendingApproval, action: (id) => post(`/pending-approvals/${id}/open-to-structure`)() },
    { name: 'POST /pending-approvals/:id/delegate', file: fileStructurePendingApproval, action: (id) => post(`/pending-approvals/${id}/delegate`, { targetUserId: delegateeId })() },
  ];

  it.each([...wfCases, ...pendingCases].map((c) => [c.name, c] as const))('%s does not fail on the SQL', async (_name, wfCase) => {
    const id = await wfCase.file();
    const res = await wfCase.action(id);
    if (res.status >= 500) {
      throw new Error(`${wfCase.name} returned ${res.status}: ${JSON.stringify(res.body?.error ?? res.body)}`);
    }
    expect({ endpoint: wfCase.name, status: res.status, error: res.body?.error }).not.toMatchObject({ status: 400 });
  });
});


/**
 * Shift-swap and CSV import against the real schema.
 *
 * Shift-swap is the multi-actor case: a swap is between two assignments held
 * by two different users, so the fixture creates two shifts, assigns one to
 * each of admin and delegatee, then files the swap and drives its actions. The
 * import endpoints take a CSV/vCard body and run batch INSERTs — worth
 * exercising against the real schema, with a one-row payload.
 */
describe('shift-swap and import run against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  const makeShift = async (): Promise<number> => {
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE(), CURDATE() + INTERVAL 7 DAY, ?, 'published', ?)`,
      [`swap-s-${tag()}`, departmentId, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL 2 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [sc.insertId, departmentId]
    );
    return sh.insertId;
  };

  const makeAssignment = async (shift: number, user: number): Promise<number> => {
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [shift, user]
    );
    return r.insertId;
  };

  /** Files a swap between a fresh admin assignment and a fresh delegatee one. */
  const fileSwap = async (): Promise<number> => {
    const mine = await makeAssignment(await makeShift(), userId);
    const theirs = await makeAssignment(await makeShift(), delegateeId);
    const cookie = await authCookie();
    const res = await request(app)
      .post('/api/v1/shift-swap')
      .set('Cookie', cookie)
      .send({ requesterAssignmentId: mine, targetAssignmentId: theirs });
    if (res.status >= 400) {
      throw new Error(`filing shift-swap failed with ${res.status}: ${JSON.stringify(res.body?.error ?? res.body)}`);
    }
    return res.body.data.id as number;
  };

  const drive = async (
    method: 'post',
    path: string,
    body?: Record<string, unknown>
  ): Promise<request.Response> => {
    const cookie = await authCookie();
    const req = request(app)[method](`/api/v1${path}`).set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
  };

  it('lists the newest request first, also among those of one second', async () => {
    const filed = [await fileSwap(), await fileSwap(), await fileSwap()];
    await admin.query('UPDATE shift_swap_requests SET created_at = NOW() + INTERVAL 1 DAY WHERE id IN (?)', [filed]);
    const res = await request(app).get('/api/v1/shift-swap').set('Cookie', await authCookie());
    expect(res.body.data.slice(0, 3).map((swap: { id: number }) => swap.id)).toEqual([...filed].reverse());
    await admin.query('UPDATE shift_swap_requests SET created_at = NOW() WHERE id IN (?)', [filed]);
  });

  it('lists the requests for shifts in a range of dates (#1215)', async () => {
    const id = await fileSwap();
    const [[{ before, day, after }]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT CAST(CURDATE() + INTERVAL 1 DAY AS CHAR) AS 'before', CAST(CURDATE() + INTERVAL 2 DAY AS CHAR) AS day,
              CAST(CURDATE() + INTERVAL 3 DAY AS CHAR) AS 'after'`
    );
    const lists = async (query: string): Promise<boolean> => {
      const res = await request(app).get(`/api/v1/shift-swap?${query}`).set('Cookie', await authCookie());
      expect(res.status).toBe(200);
      return res.body.data.some((swap: { id: number }) => swap.id === id);
    };
    expect(await lists(`startDate=${day}`)).toBe(true);
    expect(await lists(`startDate=${before}&endDate=${day}`)).toBe(true);
    expect(await lists(`startDate=${after}`)).toBe(false);
    expect(await lists(`endDate=${before}`)).toBe(false);
  });

  interface SwapCase { name: string; run: () => Promise<request.Response>; }

  const cases: SwapCase[] = [
    { name: 'POST /shift-swap', run: async () => {
      const mine = await makeAssignment(await makeShift(), userId);
      const theirs = await makeAssignment(await makeShift(), delegateeId);
      return drive('post', '/shift-swap', { requesterAssignmentId: mine, targetAssignmentId: theirs });
    } },
    { name: 'POST /shift-swap/:id/approve', run: async () => drive('post', `/shift-swap/${await fileSwap()}/approve`, {}) },
    { name: 'POST /shift-swap/:id/decline', run: async () => drive('post', `/shift-swap/${await fileSwap()}/decline`, {}) },
    { name: 'POST /shift-swap/:id/cancel', run: async () => drive('post', `/shift-swap/${await fileSwap()}/cancel`) },
    { name: 'POST /import/employees', run: async () => drive('post', '/import/employees', {
      // `role` is a required column; without it the import returns 400 with
      // per-row errors — the SQL runs either way, but a clean 200 is a truer check.
      csv: `email,firstName,lastName,role\nimp-${tag()}@example.com,Imp,Ort,Employee`,
      orgUnitId,
      defaultPassword: 'Password1!',
    }) },
    { name: 'POST /import/shifts', run: async () => drive('post', '/import/shifts', {
      csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${scheduleId},${departmentId},${inDays(21)},09:00,17:00,1,2`,
    }) },
    { name: 'POST /directory/import-vcard/preview', run: async () => drive('post', '/directory/import-vcard/preview', {
      vcf: `BEGIN:VCARD\nVERSION:3.0\nFN:Imp Ort\nEMAIL:vc-preview-${tag()}@example.com\nEND:VCARD`,
    }) },
    { name: 'POST /directory/import-vcard', run: async () => drive('post', '/directory/import-vcard', {
      vcf: `BEGIN:VCARD\nVERSION:3.0\nFN:Imp Ort\nEMAIL:vc-${tag()}@example.com\nEND:VCARD`,
      orgUnitId,
      defaultPassword: 'Password1!',
    }) },
  ];

  it.each(cases.map((c) => [c.name, c] as const))('%s does not fail on the SQL', async (_name, testCase) => {
    const res = await testCase.run();
    if (res.status >= 500) {
      throw new Error(`${testCase.name} returned ${res.status}: ${JSON.stringify(res.body?.error ?? res.body)}`);
    }
    expect({ endpoint: testCase.name, status: res.status, error: res.body?.error }).not.toMatchObject({ status: 400 });
  });

  it('refuses to approve a swap of a shift on an archived schedule (#1206)', async () => {
    const id = await fileSwap();
    // Accepted by the target and waiting for an approver.
    await admin.query(
      `UPDATE shift_swap_requests SET status = 'pending' WHERE id = ?;
       INSERT INTO pending_approvals (shift_swap_request_id, workflow_id, step_id, step_order, status)
       SELECT ?, workflow_id, id, step_order, 'pending' FROM approval_steps LIMIT 1;
       UPDATE schedules sc
         JOIN shifts s ON s.schedule_id = sc.id
         JOIN shift_assignments sa ON sa.shift_id = s.id
         JOIN shift_swap_requests r ON r.target_assignment_id = sa.id
          SET sc.status = 'archived' WHERE r.id = ?`,
      [id, id, id]
    );
    const res = await drive('post', `/shift-swap/${id}/approve`, {});
    expect({ status: res.status, message: res.body.error?.message }).toEqual({
      status: 409,
      message: 'An archived schedule cannot be changed',
    });
    const [[swap]] = await admin.query<mysql.RowDataPacket[]>('SELECT status FROM shift_swap_requests WHERE id = ?', [id]);
    expect(swap.status).toBe('pending');
  });

  describe('deleting planned work keeps what was approved or worked (#832)', () => {
    /** The swap with the number of its approval items: what a delete must leave as it was. */
    const history = async (swapId: number): Promise<unknown> => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT r.*, (SELECT COUNT(*) FROM pending_approvals pa WHERE pa.shift_swap_request_id = r.id) AS approvals
           FROM shift_swap_requests r WHERE r.id = ?`,
        [swapId]
      );
      return rows;
    };

    const remove = async (path: string): Promise<request.Response> =>
      request(app).delete(`/api/v1${path}`).set('Cookie', await authCookie()).send({});

    it.each(['assignments', 'shifts', 'schedules'] as const)(
      'refuses to delete from %s what an approved swap refers to',
      async (kind) => {
        const swapId = await fileSwap();
        await admin.query(
          `UPDATE shift_swap_requests SET status = 'approved' WHERE id = ?;
           INSERT INTO pending_approvals (shift_swap_request_id, workflow_id, step_id, step_order, status)
           SELECT ?, workflow_id, id, step_order, 'approved' FROM approval_steps LIMIT 1`,
          [swapId, swapId]
        );
        const [[ids]] = await admin.query<mysql.RowDataPacket[]>(
          `SELECT sa.id AS assignments, s.id AS shifts, s.schedule_id AS schedules
             FROM shift_swap_requests r
             JOIN shift_assignments sa ON sa.id = r.requester_assignment_id
             JOIN shifts s ON s.id = sa.shift_id
            WHERE r.id = ?`,
          [swapId]
        );
        // Only a draft gets as far as this check.
        await admin.query(`UPDATE schedules SET status = 'draft' WHERE id = ?`, [ids.schedules]);
        const before = await history(swapId);
        expect(before).toMatchObject([{ status: 'approved', approvals: 1 }]);

        const res = await remove(`/${kind}/${ids[kind]}`);

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CONFLICT');
        expect(await history(swapId)).toEqual(before);
      }
    );

    it('refuses to delete an assignment with attendance, in the service and in the database', async () => {
      const assignmentId = await makeAssignment(await makeShift(), delegateeId);
      await admin.query(
        `INSERT INTO attendance_records (user_id, shift_assignment_id, clock_in, clock_out, status)
         VALUES (?, ?, '2026-01-05 09:00:00', '2026-01-05 17:00:00', 'approved')`,
        [delegateeId, assignmentId]
      );

      expect((await remove(`/assignments/${assignmentId}`)).status).toBe(409);
      await expect(admin.query('DELETE FROM shift_assignments WHERE id = ?', [assignmentId])).rejects.toMatchObject({
        code: 'ER_ROW_IS_REFERENCED_2',
      });
    });

    it('still deletes a shift that is only planned, with its assignments', async () => {
      const shift = await makeShift();
      await makeAssignment(shift, delegateeId);

      expect((await remove(`/shifts/${shift}`)).status).toBe(200);
    });
  });
});

describe('a responsibility rule names what exists (#1198)', () => {
  const save = async (path: string, rule: Record<string, unknown>) =>
    request(app)
      .post(`/api/v1/responsibility-rules${path}`)
      .set('Cookie', await authCookie())
      .send({ subjectType: 'department', responsibleOrgUnitId: orgUnitId, ...rule });

  // A rule offers the codes of the approval steps that look rules up.
  beforeAll(() =>
    admin.query(
      `INSERT INTO approval_steps (workflow_id, step_order, approver_scope, approver_permission_code)
       SELECT id, 9, 'responsibility_rule', 'timeoff.approve' FROM approval_workflows WHERE change_type = 'TimeOff.Request'`
    )
  );
  afterAll(() => admin.query('DELETE FROM approval_steps WHERE step_order = 9'));

  it('saves a rule made of the offered options', async () => {
    const options = await request(app).get('/api/v1/responsibility-rules/options').set('Cookie', await authCookie());

    expect(options.body.data.permissionCodes).toEqual(['timeoff.approve']);
    expect(options.body.data.roles).toContainEqual({ id: expect.any(Number), name: 'Manager' });
    const department = options.body.data.departments.find((d: { id: number }) => d.id === departmentId);
    expect(department).toEqual({ id: departmentId, name: expect.any(String), isActive: true });
    expect((await save('', { subjectId: department.id, permissionCode: 'timeoff.approve' })).status).toBe(201);
  });

  it.each([
    ['permission code', { permissionCode: 'timeoff.aprove' }],
    ['subject', { subjectId: 999_999 }],
  ])('answers 400 for an unknown %s', async (_what, wrong) => {
    const { subjectId, permissionCode } = { subjectId: departmentId, permissionCode: 'timeoff.approve', ...wrong };

    expect((await save('', { subjectId, permissionCode })).status).toBe(400);
    expect((await save('/bulk', { subjectIds: [subjectId], permissionCodes: [permissionCode] })).status).toBe(400);
  });
});

describe('an org unit in use cannot be deleted (#832)', () => {
  const makeUnit = async (parentId: number | null = null): Promise<number> => {
    const [unit] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO org_units (name, parent_id) VALUES ('In use', ?)`,
      [parentId]
    );
    return unit.insertId;
  };

  const uses: Array<[string, (unitId: number) => Promise<unknown>]> = [
    ['a sub-unit', (unitId) => makeUnit(unitId)],
    ['a member', (unitId) =>
      admin.query(
        `INSERT INTO users (email, password_hash, first_name, last_name) VALUES ('in-use@example.com', 'x', 'In', 'Use');
         INSERT INTO user_org_units (user_id, org_unit_id) VALUES (LAST_INSERT_ID(), ?)`,
        [unitId]
      )],
    ['a loan', (unitId) =>
      admin.query(
        `INSERT INTO employee_loans (user_id, from_org_unit_id, to_org_unit_id, start_date, end_date, status)
         VALUES (?, ?, ?, '2026-01-01', '2026-01-31', 'approved')`,
        [delegateeId, orgUnitId, unitId]
      )],
    ['a responsibility rule', (unitId) =>
      admin.query(
        `INSERT INTO responsibility_rules (subject_type, permission_code, responsible_org_unit_id)
         VALUES ('all', 'schedule.read', ?)`,
        [unitId]
      )],
  ];

  it.each(uses)('because of %s', async (_use, addTo) => {
    const unitId = await makeUnit();
    await addTo(unitId);

    const res = await request(app).delete(`/api/v1/org/units/${unitId}`).set('Cookie', await authCookie());

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    await expect(admin.query('DELETE FROM org_units WHERE id = ?', [unitId])).rejects.toMatchObject({
      code: 'ER_ROW_IS_REFERENCED_2',
    });
  });
});

/**
 * Overnight shifts, end to end against real MySQL.
 *
 * WHY THIS BLOCK IS MANDATORY RATHER THAN NICE TO HAVE: the fix for #465
 * introduced new SQL — `TIMESTAMP(s.date, s.start_time)` plus a computed
 * `INTERVAL ... SECOND` — and the unit suite can only prove that a string was
 * composed. Whether MySQL parses that expression, and whether it produces the
 * right answer, is exactly what a mocked pool cannot show. This is the same
 * class of gap that let three list endpoints return 500 in every deployment
 * while 2479 mocked tests passed.
 *
 * The assertions here are stronger than the sweeps above: those ask only "did
 * MySQL execute this", because their subject is SQL validity. Here the subject
 * is the ANSWER, so each case asserts which conflicts come back.
 */
describe('overnight shifts run against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  /** An open shift on `date`, with nobody on it. Returns its id. */
  const openShift = async (date: string, startTime: string, endTime: string): Promise<number> => {
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, ?, ?, ?, 'draft', ?)`,
      [`on-${tag()}`, date, date, departmentId, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, ?, ?, ?, 1, 3, 'open')`,
      [sc.insertId, departmentId, date, startTime, endTime]
    );
    return sh.insertId;
  };

  /** A shift on `date`, assigned to the admin fixture user. Returns its id. */
  const assignedShift = async (date: string, startTime: string, endTime: string): Promise<number> => {
    const id = await openShift(date, startTime, endTime);
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [id, userId]
    );
    return id;
  };

  const conflictsFor = async (date: string, startTime: string, endTime: string) => {
    const { AssignmentValidator } = require('../../services/AssignmentValidator');
    const { database } = require('../../config/database');
    return new AssignmentValidator(database.getPool()).checkConflicts(
      userId,
      date,
      startTime,
      endTime
    );
  };

  it('accepts an overnight shift through the API', async () => {
    const cookie = await authCookie();
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2033-06-01', '2033-06-30', ?, 'draft', ?)`,
      [`on-api-${tag()}`, departmentId, userId]
    );
    // The request schema used to reject this outright with
    // "overnight shifts are not supported", while every downstream consumer
    // implemented them. A 400 here means that refusal came back.
    const res = await request(app)
      .post('/api/v1/shifts')
      .set('Cookie', cookie)
      .send({
        scheduleId: sc.insertId,
        departmentId,
        date: '2033-06-02',
        startTime: '22:00',
        endTime: '06:00',
        minStaff: 1,
        maxStaff: 2,
      });
    expect(res.status).toBeLessThan(400);
  });

  it('still rejects a zero-length shift', async () => {
    const cookie = await authCookie();
    const res = await request(app)
      .post('/api/v1/shifts')
      .set('Cookie', cookie)
      .send({
        scheduleId,
        departmentId,
        date: '2033-06-03',
        startTime: '08:00',
        endTime: '08:00',
        minStaff: 1,
        maxStaff: 2,
      });
    expect(res.status).toBe(400);
  });

  it('detects two overnight shifts overlapping on the same date', async () => {
    // 22:00-06:00 and 23:00-07:00 both dated the 10th genuinely overlap.
    // The old wall-clock query missed this: '22:00' < '07:00' is false as a
    // string comparison once the clock has wrapped.
    await assignedShift('2033-07-10', '22:00:00', '06:00:00');
    const conflicts = await conflictsFor('2033-07-10', '23:00', '07:00');
    expect(conflicts.length).toBeGreaterThan(0);
  });

  it('detects an overnight shift overlapping the following morning', async () => {
    // 22:00-06:00 on the 20th vs 02:00-08:00 on the 21st: a real overlap of
    // 02:00-06:00. The old query filtered on `s.date = '2033-07-21'` and never
    // looked at the row dated the 20th.
    await assignedShift('2033-07-20', '22:00:00', '06:00:00');
    const conflicts = await conflictsFor('2033-07-21', '02:00', '08:00');
    expect(conflicts.length).toBeGreaterThan(0);
  });

  it('does not report a conflict once the overnight shift has ended', async () => {
    // 22:00-06:00 on the 25th vs 09:00-17:00 on the 26th: adjacent, not
    // overlapping. Widening the date filter to the neighbouring days must not
    // turn every nearby shift into a conflict.
    await assignedShift('2033-07-25', '22:00:00', '06:00:00');
    const conflicts = await conflictsFor('2033-07-26', '09:00', '17:00');
    expect(conflicts).toEqual([]);
  });

  it('does not report a conflict for a shift ending before the overnight one starts', async () => {
    await assignedShift('2033-08-05', '22:00:00', '06:00:00');
    const conflicts = await conflictsFor('2033-08-05', '09:00', '17:00');
    expect(conflicts).toEqual([]);
  });

  it('counts a night shift as the same hours in attendance and reports (#1006)', async () => {
    const date = '2033-08-15';
    await assignedShift(date, '22:00:00', '06:00:00');
    const cookie = await authCookie();

    const range = `startDate=${date}&endDate=${date}`;
    const attendance = await request(app).get(`/api/v1/attendance/cost-estimate?${range}`).set('Cookie', cookie);
    const report = await request(app).get(`/api/v1/reports/hours-worked?${range}`).set('Cookie', cookie);

    expect(attendance.body.data).toMatchObject({ plannedHours: 8, plannedCost: 160 });
    expect(report.body.data).toEqual([expect.objectContaining({ userId, hours: 8 })]);
  });

  describe('available employees (#982)', () => {
    /** Why the admin fixture user, a member of the department, cannot take the shift; null when they can. */
    const reasonAgainst = async (shift: number): Promise<string | null> => {
      const res = await request(app)
        .get(`/api/v1/assignments/shift/${shift}/available-employees`)
        .set('Cookie', await authCookie());
      expect(res.status).toBe(200);
      return res.body.data.find((employee: { userId: number }) => employee.userId === userId).unavailableReason;
    };
    const isOffered = async (shift: number): Promise<boolean> => (await reasonAgainst(shift)) === null;

    it('refuses a person whose evening shift runs into the night shift', async () => {
      await assignedShift('2033-09-01', '18:00:00', '23:00:00');
      expect(await isOffered(await openShift('2033-09-01', '22:00:00', '06:00:00'))).toBe(false);
    });

    it('refuses a person still on the previous night shift', async () => {
      await assignedShift('2033-09-05', '22:00:00', '06:00:00');
      expect(await isOffered(await openShift('2033-09-06', '05:00:00', '13:00:00'))).toBe(false);
    });

    it('counts a shift that ends when this one starts as too little rest, not as an overlap', async () => {
      await assignedShift('2033-09-10', '06:00:00', '14:00:00');
      expect(await reasonAgainst(await openShift('2033-09-10', '14:00:00', '22:00:00'))).toMatch(/^Only 0\.0h of rest/);
      expect(await conflictsFor('2033-09-10', '14:00', '22:00')).toEqual([]);
    });

    it('refuses a person who is unavailable that day', async () => {
      await admin.query(
        `INSERT INTO user_unavailability (user_id, start_date, end_date) VALUES (?, '2033-09-14', '2033-09-15')`,
        [userId]
      );
      expect(await isOffered(await openShift('2033-09-15', '09:00:00', '17:00:00'))).toBe(false);
      expect(await isOffered(await openShift('2033-09-16', '09:00:00', '17:00:00'))).toBe(true);
    });

    it('refuses a person away for some hours only the shifts they overlap', async () => {
      await admin.query(
        `INSERT INTO user_unavailability (user_id, start_date, end_date, start_time, end_time)
         VALUES (?, '2033-09-24', '2033-09-24', '08:00:00', '12:00:00')`,
        [userId]
      );
      expect(await isOffered(await openShift('2033-09-24', '06:00:00', '08:00:00'))).toBe(true);
      expect(await isOffered(await openShift('2033-09-24', '11:00:00', '15:00:00'))).toBe(false);
      expect(await isOffered(await openShift('2033-09-24', '12:00:00', '16:00:00'))).toBe(true);
      expect(await isOffered(await openShift('2033-09-24', '22:00:00', '06:00:00'))).toBe(true);
      expect(await isOffered(await openShift('2033-09-24', '10:00:00', '02:00:00'))).toBe(false);
    });

    it('refuses a person missing a skill the shift requires, or below its level', async () => {
      const shift = await openShift('2033-09-20', '09:00:00', '17:00:00');
      const [skill] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO skills (name, is_active) VALUES (?, 1)`,
        [`sk-${tag()}`]
      );
      await admin.query(`INSERT INTO shift_skills (shift_id, skill_id) VALUES (?, ?)`, [shift, skill.insertId]);
      expect(await isOffered(shift)).toBe(false);

      await admin.query(`INSERT INTO user_skills (user_id, skill_id) VALUES (?, ?)`, [userId, skill.insertId]);
      expect(await isOffered(shift)).toBe(true);

      await admin.query(`UPDATE shift_skills SET min_proficiency = 3 WHERE shift_id = ?`, [shift]);
      const holdAt = (level: number | null) =>
        admin.query(`UPDATE user_skills SET proficiency_level = ? WHERE user_id = ? AND skill_id = ?`, [
          level, userId, skill.insertId,
        ]);
      await holdAt(null); // never recorded, which is not a low level
      expect(await isOffered(shift)).toBe(true);
      await holdAt(2);
      expect(await isOffered(shift)).toBe(false);
      await holdAt(3);
      expect(await isOffered(shift)).toBe(true);
    });
  });
});

describe("a person's shifts within a range of dates (#1208)", () => {
  it.each([
    ['startDate=2046-07-02', ['2046-07-02', '2046-07-03']],
    ['startDate=2046-07-01&endDate=2046-07-02', ['2046-07-01', '2046-07-02']],
  ])('%s', async (query, days) => {
    const insert = async (sql: string, params: (string | number)[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const person = await insert(
      `INSERT INTO users (email, password_hash, first_name, last_name) VALUES (?, 'x', 'Range', 'Person')`,
      [`range-${days[0]}-${Date.now()}@example.com`]
    );
    for (const day of ['2046-07-01', '2046-07-02', '2046-07-03']) {
      const shift = await insert(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff)
         VALUES (?, ?, ?, '09:00', '17:00', 1, 2)`,
        [scheduleId, departmentId, day]
      );
      await insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [shift, person]);
    }
    const res = await request(app).get(`/api/v1/assignments/user/${person}?${query}`).set('Cookie', await authCookie());
    expect(res.status).toBe(200);
    expect(res.body.data.map((a: { shiftDate: string }) => a.shiftDate.slice(0, 10))).toEqual(days);
  });
});

describe('a shift stays inside its schedule (#1209)', () => {
  it('refuses another day, another department and an archived schedule, on creation, edit and import', async () => {
    const insert = async (sql: string, params: (string | number)[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const name = `placement-${Date.now()}`;
    const dept = await insert(`INSERT INTO departments (name, is_active) VALUES (?, 1)`, [name]);
    const schedule = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2046-05-01', '2046-05-31', ?, 'draft', ?)`,
      [name, dept, userId]
    );
    const cookie = await authCookie();
    const create = (over: object = {}) =>
      request(app).post('/api/v1/shifts').set('Cookie', cookie).send({
        scheduleId: schedule, departmentId: dept, date: '2046-05-31',
        startTime: '09:00', endTime: '17:00', minStaff: 1, maxStaff: 2, ...over,
      });

    // The last day belongs to the schedule.
    const created = await create();
    expect(created.status).toBe(201);
    expect((await create({ date: '2046-06-01' })).status).toBe(400);
    expect((await create({ departmentId })).status).toBe(400);

    const edit = (body: object) =>
      request(app).put(`/api/v1/shifts/${created.body.data.id}`).set('Cookie', cookie).send(body);
    expect((await edit({ date: '2046-04-30' })).status).toBe(400);
    expect((await edit({ date: '2046-05-01' })).status).toBe(200);

    const imported = await request(app).post('/api/v1/import/shifts').set('Cookie', cookie).send({
      csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${schedule},${dept},2046-05-02,09:00,17:00,1,2\n${schedule},${dept},2046-06-01,09:00,17:00,1,2`,
    });
    expect(imported.status).toBe(400);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM shifts WHERE schedule_id = ?`, [schedule]);
    expect(rows).toEqual([{ id: created.body.data.id }]);

    await admin.query(`UPDATE schedules SET status = 'archived' WHERE id = ?`, [schedule]);
    expect((await create()).status).toBe(409);
    expect((await edit({ notes: 'late' })).status).toBe(409);
  });
});

describe('skills required by a shift or a template (#1024)', () => {
  it.each([
    ['shifts', () => ({ scheduleId, date: inDays(22) })],
    ['shifts/templates', () => ({ name: 'Required skills' })],
  ])('POST and PUT /%s keep the levels and the head count', async (path, own) => {
    const [skill] = await admin.query<mysql.ResultSetHeader>(`INSERT INTO skills (name, is_active) VALUES (?, 1)`, [
      `required-${path}-${Date.now()}`,
    ]);
    const requiredSkills = [{ skillId: skill.insertId, minProficiency: 2, minQualifiedLevel: 4, minQualifiedStaff: 1 }];
    const cookie = await authCookie();
    const created = await request(app).post(`/api/v1/${path}`).set('Cookie', cookie).send({
      departmentId, startTime: '09:00', endTime: '17:00', minStaff: 1, maxStaff: 2, requiredSkills, ...own(),
    });
    expect(created.status).toBe(201);

    // An edit that does not name the skills must not erase them.
    const url = `/api/v1/${path}/${created.body.data.id}`;
    expect((await request(app).put(url).set('Cookie', cookie).send({ maxStaff: 3 })).status).toBe(200);
    const read = await request(app).get(url).set('Cookie', cookie);
    expect(read.body.data).toMatchObject({ maxStaff: 3, requiredSkills });

    await request(app).put(url).set('Cookie', cookie).send({ requiredSkills: [] });
    expect((await request(app).get(url).set('Cookie', cookie)).body.data.requiredSkills).toEqual([]);
  });

  it.each([
    ['below the level', 2, 409],
    ['at the level', 3, 201],
    ['with no level recorded', null, 201],
  ])('a person %s the shift asks for gets %s from a manual assignment', async (label, level, status) => {
    const insert = async (sql: string, params: (string | number | null)[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const skill = await insert(`INSERT INTO skills (name, is_active) VALUES (?, 1)`, [`level-${label}-${Date.now()}`]);
    await insert(`INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, ?)`, [userId, skill, level]);
    const shift = await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff)
       VALUES (?, ?, ?, '09:00', '11:00', 1, 2)`,
      [scheduleId, departmentId, `2046-03-0${(level ?? 1) * 2}`]
    );
    await insert(`INSERT INTO shift_skills (shift_id, skill_id, min_proficiency) VALUES (?, ?, 3)`, [shift, skill]);

    const res = await request(app).post('/api/v1/assignments').set('Cookie', await authCookie()).send({ shiftId: shift, userId });
    expect(res.status).toBe(status);
  });

  it.each([
    ['a level without a head count', [{ skillId: 1, minQualifiedLevel: 4 }]],
    ['the same skill twice', [{ skillId: 1 }, { skillId: 1 }]],
  ])('refuses %s', async (_case, requiredSkills) => {
    const res = await request(app).put(`/api/v1/shifts/${shiftId}`).set('Cookie', await authCookie()).send({ requiredSkills });
    expect(res.status).toBe(400);
  });
});

describe('system settings (#884)', () => {
  it('seeds every setting the application reads, and no other', async () => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT CONCAT(category, '.', \`key\`) AS name, default_value AS fallback
         FROM system_settings WHERE category <> 'runtime'`
    );
    expect(Object.fromEntries(rows.map((row) => [row.name, row.fallback]))).toEqual(
      Object.fromEntries(Object.entries(SETTINGS).map(([name, setting]) => [name, setting.default]))
    );
  });

  it('refuses a value the setting cannot have and stores a valid one', async () => {
    const cookie = await authCookie();
    const put = (value: string) =>
      request(app).put('/api/v1/settings/general/currency').set('Cookie', cookie).send({ value });
    expect((await put('QQQ')).status).toBe(400);
    expect((await put('GBP')).status).toBe(200);
    expect((await request(app).get('/api/v1/settings/currency').set('Cookie', cookie)).body.data).toEqual({ currency: 'GBP' });
    expect((await put('EUR')).status).toBe(200);
  });

  it.each([
    ['with a daily cap', 6],
    ['without a daily cap', null],
  ])('tells a person the limits of the contract in force, not those of their preferences, %s', async (_name, perDay) => {
    const email = `limits-${Date.now()}@example.com`;
    const [user] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Part', 'Time', 1)`,
      [email, await bcrypt.hash(ADMIN_PASSWORD, 4)]
    );
    await admin.query('INSERT INTO user_preferences (user_id, max_hours_per_week) VALUES (?, 40)', [user.insertId]);
    const [contract] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO employment_contracts (name, max_hours_per_week, max_hours_per_day) VALUES (?, 20, ?)`,
      [`limits-${Date.now()}`, perDay]
    );
    await admin.query(
      `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, '2020-01-01')`,
      [user.insertId, contract.insertId]
    );
    const res = await request(app).get('/api/v1/preferences/me/limits').set('Cookie', await loginCookie(email, ADMIN_PASSWORD));
    expect(res.status).toBe(200);
    expect(res.body.data.maxHoursPerWeek).toBe(20);
    // Absent, not null, when no contract sets one.
    expect(res.body.data.maxHoursPerDay).toBe(perDay ?? undefined);
  });
});

describe('creating shifts from a template (#752)', () => {
  it('fills the weekdays of a four-week draft once, however often it is asked', async () => {
    const insert = async (sql: string, params: (string | number)[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const name = `from-template-${Date.now()}`;
    const dept = await insert(`INSERT INTO departments (name, is_active) VALUES (?, 1)`, [name]);
    const schedule = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2046-01-01', '2046-01-28', ?, 'draft', ?)`,
      [name, dept, userId]
    );
    const template = await insert(
      `INSERT INTO shift_templates (name, department_id, start_time, end_time, min_staff, max_staff)
       VALUES (?, ?, '22:00:00', '06:00:00', 2, 4)`,
      [name, dept]
    );
    const skill = await insert(`INSERT INTO skills (name, is_active) VALUES (?, 1)`, [name]);
    await insert(
      `INSERT INTO shift_template_skills (template_id, skill_id, min_qualified_level, min_qualified_staff)
       VALUES (?, ?, 4, 1)`,
      [template, skill]
    );

    const cookie = await authCookie();
    const fill = () =>
      request(app)
        .post(`/api/v1/schedules/${schedule}/shifts/from-template`)
        .set('Cookie', cookie)
        .send({ templateId: template, startDate: '2046-01-01', endDate: '2046-01-28', daysOfWeek: [1, 2, 3, 4, 5] });

    // 1 January 2046 is a Monday.
    const weekdays = [1, 8, 15, 22].flatMap((monday) =>
      [0, 1, 2, 3, 4].map((offset) => `2046-01-${String(monday + offset).padStart(2, '0')}`)
    );
    const [first, second] = await Promise.all([fill(), fill()]);
    expect([first.status, second.status]).toEqual([201, 201]);
    const [filled, repeated] = first.body.data.shiftIds.length ? [first, second] : [second, first];
    expect(filled.body.data).toEqual({ shiftIds: expect.any(Array), skippedDates: [] });
    expect(repeated.body.data).toEqual({ shiftIds: [], skippedDates: weekdays });

    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT DATE_FORMAT(s.date, '%Y-%m-%d') AS day, s.start_time, s.end_time, s.min_staff, s.max_staff,
              s.department_id, s.template_id, ss.skill_id,
              ss.min_qualified_level, ss.min_qualified_staff
         FROM shifts s JOIN shift_skills ss ON ss.shift_id = s.id
        WHERE s.schedule_id = ? ORDER BY s.date`,
      [schedule]
    );
    expect(rows).toEqual(
      weekdays.map((day) => ({
        day, start_time: '22:00:00', end_time: '06:00:00', min_staff: 2, max_staff: 4,
        department_id: dept, template_id: template, skill_id: skill,
        min_qualified_level: 4, min_qualified_staff: 1,
      }))
    );
    const [audit] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id FROM audit_logs WHERE action = 'shift.created_from_template' AND entity_id = ?`,
      [schedule]
    );
    expect(audit).toEqual([{ user_id: userId }, { user_id: userId }]);

    // A single shift names the template it came from, and only one of its department.
    const single = (departmentId: number) =>
      request(app).post('/api/v1/shifts').set('Cookie', cookie).send({
        scheduleId: schedule, departmentId, templateId: template, date: '2046-01-06',
        startTime: '22:00', endTime: '06:00', minStaff: 1, maxStaff: 2,
      });
    expect((await single(departmentId)).status).toBe(400);
    const created = await single(dept);
    expect(created.status).toBe(201);
    const listed = await request(app).get(`/api/v1/shifts?scheduleId=${schedule}&date=2046-01-06`).set('Cookie', cookie);
    expect(listed.body.data).toEqual([expect.objectContaining({ id: created.body.data.id, templateId: template, templateName: name })]);
  });
});

it('includes the whole last day in the audit list and its export (#1297)', async () => {
  const action = `itest.today-${Date.now()}`;
  await admin.query('INSERT INTO audit_logs (user_id, action) VALUES (?, ?)', [userId, action]);
  const [[{ today }]] = await admin.query<mysql.RowDataPacket[]>(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today`);
  const cookie = await authCookie();
  const query = { action, fromDate: today, toDate: today };

  const list = await request(app).get('/api/v1/audit-logs').set('Cookie', cookie).query(query);
  expect(list.body.data.items).toEqual([expect.objectContaining({ action, userId })]);
  const file = await request(app).get('/api/v1/audit-logs/export').set('Cookie', cookie).query({ ...query, format: 'csv' });
  expect(file.status).toBe(200);
  expect(file.text).toContain(action);
});

describe('audit entries of planning (#1292)', () => {
  const name = `audit-planning-${Date.now()}`;
  let cookie: string;
  let dept: number;
  let since: number;

  const call = async (method: 'post' | 'put' | 'delete', path: string, body?: object) => {
    const res = await request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body);
    expect({ path, error: res.body.error }).toEqual({ path, error: undefined });
    return res.body.data;
  };
  const entries = async () => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, action, entity_id, justification, before_snapshot, after_snapshot FROM audit_logs WHERE id > ? ORDER BY id`,
      [since]
    );
    return rows;
  };

  beforeAll(async () => {
    cookie = await authCookie();
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, is_active, org_unit_id) VALUES (?, 1, ?)`,
      [name, orgUnitId]
    );
    dept = res.insertId;
  });

  beforeEach(async () => {
    const [[{ last }]] = await admin.query<mysql.RowDataPacket[]>('SELECT COALESCE(MAX(id), 0) AS last FROM audit_logs');
    since = last;
  });

  it('keeps one entry with its author for every change', async () => {
    const times = { startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 2 };
    const template = await call('post', '/shifts/templates', { name, departmentId: dept, ...times });
    await call('put', `/shifts/templates/${template.id}`, { minStaff: 2 });
    await call('delete', `/shifts/templates/${template.id}`);

    const schedule = await call('post', '/schedules', {
      name, departmentId: dept, startDate: '2047-01-01', endDate: '2047-01-31',
    });
    await call('put', `/schedules/${schedule.id}`, { endDate: '2047-01-30' });
    const shift = await call('post', '/shifts', { scheduleId: schedule.id, departmentId: dept, date: '2047-01-02', ...times });
    await call('put', `/shifts/${shift.id}`, { date: '2047-01-03' });
    await call('post', '/import/shifts', {
      csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${schedule.id},${dept},2047-01-04,09:00,17:00,1,2\n${schedule.id},${dept},2047-01-05,09:00,17:00,1,2`,
    });
    const copy = await call('post', `/schedules/${schedule.id}/duplicate`, {
      name: `${name}-copy`, startDate: '2047-02-01', endDate: '2047-02-28',
    });
    await call('delete', `/shifts/${shift.id}`);
    await call('delete', `/schedules/${schedule.id}`);
    await call('post', '/import/employees', {
      csv: `email,firstName,lastName,role\n${name}@example.com,Imp,Ort,Employee`, orgUnitId, defaultPassword: 'Password1!',
    });

    const rows = await entries();
    expect(rows.map((r) => [r.action, r.entity_id])).toEqual([
      ['shift_template.create', template.id],
      ['shift_template.update', template.id],
      ['shift_template.delete', template.id],
      ['schedule.create', schedule.id],
      ['schedule.update', schedule.id],
      ['shift.create', shift.id],
      ['shift.update', shift.id],
      ['shift.import', null],
      ['schedule.duplicate', copy.id],
      ['shift.delete', shift.id],
      ['schedule.delete', schedule.id],
      ['user.import', null],
    ]);
    expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set([userId]));

    const entry = (action: string) => rows.find((r) => r.action === action)!;
    expect(entry('schedule.update').before_snapshot).toMatchObject({ startDate: '2047-01-01', endDate: '2047-01-31' });
    expect(entry('schedule.update').after_snapshot).toMatchObject({ startDate: '2047-01-01', endDate: '2047-01-30' });
    expect(entry('shift.update').before_snapshot).toMatchObject({ date: '2047-01-02' });
    expect(entry('shift.delete').before_snapshot).toMatchObject({ date: '2047-01-03', scheduleId: schedule.id });
    expect(entry('shift.import').after_snapshot).toEqual({ created: 2, scheduleIds: [schedule.id] });
    expect(entry('schedule.duplicate').after_snapshot).toMatchObject({ sourceId: schedule.id, createdShifts: 3, skippedShifts: 0 });
    expect(entry('user.import').after_snapshot).toEqual({ created: 1, orgUnitId, roles: ['Employee'] });
  });

  it('keeps one entry for a generated draft and for a re-plan proposed, applied and rejected', async () => {
    const shift = { startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 1 };
    const schedule = await call('post', '/schedules', {
      name: `${name}-replan`, departmentId: dept, startDate: '2049-01-01', endDate: '2049-01-31',
    });
    await call('post', '/shifts', { scheduleId: schedule.id, departmentId: dept, date: '2049-01-04', ...shift });
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Audit', 'Draft', 1)`,
      [`${name}-draft@example.com`]
    );
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [person.insertId, dept]);
    const generate = () => call('post', `/schedules/${schedule.id}/generate`, {});

    expect(await generate()).toMatchObject({ status: 'OK', assignmentsCreated: 1 });
    await admin.query(`UPDATE schedules SET status = 'published', published_at = NOW() WHERE id = ?`, [schedule.id]);
    const decide = async (decision: 'apply' | 'reject') => {
      const { proposalId } = await generate();
      await call('post', `/schedules/${schedule.id}/replan-proposals/${proposalId}/${decision}`, { reason: `${decision} it` });
    };
    await decide('reject');
    await decide('apply');

    const rows = (await entries()).filter((r) => r.entity_id === schedule.id && r.action !== 'schedule.create');
    expect(rows.map((r) => [r.action, r.user_id, r.justification])).toEqual([
      ['schedule.generate', userId, null],
      ['schedule.replan_propose', userId, null],
      ['schedule.replan_reject', userId, 'reject it'],
      ['schedule.replan_propose', userId, null],
      ['schedule.replan_apply', userId, 'apply it'],
    ]);
    expect(rows[0].after_snapshot).toEqual({ created: 1, withheld: 0 });
  });

  it('keeps neither the change nor the entry when one of them fails', async () => {
    const [schedule] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2048-01-01', '2048-01-31', ?, 'draft', ?)`,
      [name, dept, userId]
    );
    const refused = await request(app).post('/api/v1/import/shifts').set('Cookie', cookie).send({
      csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${schedule.insertId},${dept},2048-03-01,09:00,17:00,1,2`,
    });
    expect(refused.status).toBe(400);

    await admin.query(
      `CREATE TRIGGER itest_audit_down BEFORE INSERT ON audit_logs FOR EACH ROW
       BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit down'; END`
    );
    try {
      const res = await request(app).put(`/api/v1/schedules/${schedule.insertId}`).set('Cookie', cookie).send({ name: 'Renamed' });
      expect(res.status).toBe(500);
    } finally {
      await admin.query('DROP TRIGGER itest_audit_down');
    }
    const [[row]] = await admin.query<mysql.RowDataPacket[]>('SELECT name FROM schedules WHERE id = ?', [schedule.insertId]);
    expect(row.name).toBe(name);
    expect(await entries()).toEqual([]);
  });
});

/**
 * Working-time limits must not be self-settable, verified against real MySQL.
 *
 * The unit suite asserts the router never passes the limit fields to the
 * service. That proves the contract, but not that the stored row is unchanged
 * — a schema strips unknown keys, so the request returns 200 either way, and a
 * test asserting "the call succeeded" passes against the defect. Reading the
 * row back afterwards is the only assertion that distinguishes them.
 */
describe('self-service preferences run against the real schema', () => {
  const readLimits = async (): Promise<{ max_hours_per_week: number; max_consecutive_days: number }> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT max_hours_per_week, max_consecutive_days FROM user_preferences WHERE user_id = ?',
      [userId]
    );
    return rows[0] as { max_hours_per_week: number; max_consecutive_days: number };
  };

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO user_preferences (user_id, max_hours_per_week, min_hours_per_week, max_consecutive_days)
       VALUES (?, 32, 0, 4)
       ON DUPLICATE KEY UPDATE max_hours_per_week = 32, max_consecutive_days = 4`,
      [userId]
    );
  });

  it('stores the genuine preferences sent to /me', async () => {
    const cookie = await authCookie();
    const res = await request(app)
      .put('/api/v1/preferences/me')
      .set('Cookie', cookie)
      .send({ notes: 'prefers mornings' });
    expect(res.status).toBeLessThan(400);
  });

  it('leaves the working-time limits untouched when /me tries to set them', async () => {
    const cookie = await authCookie();
    const before = await readLimits();

    const res = await request(app)
      .put('/api/v1/preferences/me')
      .set('Cookie', cookie)
      .send({ maxHoursPerWeek: 80, maxConsecutiveDays: 14, notes: 'nice try' });

    // Accepted — the unknown keys are stripped, not rejected — so the status
    // says nothing. The stored row is what matters.
    expect(res.status).toBeLessThan(400);
    expect(await readLimits()).toEqual(before);
  });

  it('still lets a manager set them through /:userId', async () => {
    // The admin fixture holds preferences.manage, so narrowing the
    // self-service body must not have removed the capability itself.
    const cookie = await authCookie();
    const res = await request(app)
      .put(`/api/v1/preferences/${userId}`)
      .set('Cookie', cookie)
      .send({ maxHoursPerWeek: 36, maxConsecutiveDays: 5 });

    expect(res.status).toBeLessThan(400);
    const after = await readLimits();
    expect(Number(after.max_hours_per_week)).toBe(36);
    expect(Number(after.max_consecutive_days)).toBe(5);
  });

  it('shows the manager the limits of today and refuses an assignment beyond them', async () => {
    const cookie = await authCookie();
    const tag = `limits-${Date.now()}`;
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Own', 'Limit', 1)`,
      [`${tag}@example.com`]
    );
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, description, is_active) VALUES (?, 'limits', 1)`,
      [tag]
    );
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [person.insertId, dept.insertId]);
    const [schedule] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE() + INTERVAL 400 DAY, CURDATE() + INTERVAL 401 DAY, ?, 'draft', ?)`,
      [tag, dept.insertId, userId]
    );
    const path = `/api/v1/preferences/${person.insertId}`;

    const before = await request(app).get(path).set('Cookie', cookie);
    expect(before.body.data.preferences).toBeNull();
    expect(before.body.data.limits.maxHoursPerWeek.source).not.toBe('person');

    await request(app).put(path).set('Cookie', cookie).send({ maxHoursPerWeek: 8 });
    const saved = await request(app).get(path).set('Cookie', cookie);
    expect(saved.body.data.limits.maxHoursPerWeek).toEqual({ value: 8, source: 'person' });

    for (const day of [400, 401]) {
      const [shift] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, CURDATE() + INTERVAL ? DAY, '09:00:00', '17:00:00', 1, 1, 'open')`,
        [schedule.insertId, dept.insertId, day]
      );
      await request(app)
        .post('/api/v1/assignments')
        .set('Cookie', cookie)
        .send({ shiftId: shift.insertId, userId: person.insertId });
    }
    const [refused] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT code FROM compliance_violations WHERE user_id = ?',
      [person.insertId]
    );
    expect(refused.map((r) => r.code)).toEqual(['MAX_WEEKLY_HOURS']);
  });
});

/**
 * A stated shift preference is stored and changes a generated schedule (#1035).
 */
describe('shift preferences reach the generated schedule (#1035)', () => {
  const DATE = '2047-03-04';
  const weekday = new Date(`${DATE}T00:00:00Z`).getUTCDay();
  const avoidMorning = { weekday, timeOfDay: 'morning', wish: 'avoided' };

  const insert = async (sql: string, params: unknown[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;

  /** A draft with one morning shift for one person, and that many people who can work it. */
  const morningShift = async (people: number) => {
    const name = `shift-preference-${Date.now()}-${process.hrtime()[1]}`;
    const dept = await insert('INSERT INTO departments (name, is_active) VALUES (?, 1)', [name]);
    const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 4);
    const staff: Array<{ id: number; cookie: string }> = [];
    for (let i = 0; i < people; i++) {
      const email = `${name}-${i}@example.com`;
      const id = await insert(
        `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Early', 'Riser', 1)`,
        [email, passwordHash]
      );
      await insert('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [id, dept]);
      staff.push({ id, cookie: await loginCookie(email, ADMIN_PASSWORD) });
    }
    const scheduleId = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by) VALUES (?, ?, ?, ?, 'draft', ?)`,
      [name, DATE, DATE, dept, userId]
    );
    await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, ?, '07:00:00', '15:00:00', 1, 1, 'open')`,
      [scheduleId, dept, DATE]
    );
    return { scheduleId, staff };
  };

  const state = (cookie: string, preferences: unknown[]) =>
    request(app).put('/api/v1/preferences/me/shifts').set('Cookie', cookie).send({ preferences });

  /** Generates the schedule and returns who got the shift. */
  const assigned = async (scheduleId: number): Promise<number[]> => {
    const res = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/generate`)
      .set('Cookie', await authCookie())
      .send({});
    expect(res.status).toBe(200);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT sa.user_id FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id WHERE s.schedule_id = ?`,
      [scheduleId]
    );
    return rows.map((row) => row.user_id as number);
  };

  // Either of the two, so the result cannot come from the order of the staff.
  it.each([
    [0, 1],
    [1, 0],
  ])('gives the shift to the other person when person %i avoids it', async (avoiding, other) => {
    const { scheduleId, staff } = await morningShift(2);
    expect((await state(staff[avoiding].cookie, [avoidMorning])).status).toBe(200);
    expect(await assigned(scheduleId)).toEqual([staff[other].id]);
  });

  it('still staffs the shift when the only person avoids it', async () => {
    const { scheduleId, staff } = await morningShift(1);
    expect((await state(staff[0].cookie, [avoidMorning])).status).toBe(200);
    expect(await assigned(scheduleId)).toEqual([staff[0].id]);
  });

  it('replaces the list, refuses a repeated slot, and sets no working-time limit', async () => {
    const { staff } = await morningShift(1);
    const { id, cookie } = staff[0];
    const night = { weekday: 0, timeOfDay: 'night', wish: 'preferred' };
    expect((await state(cookie, [avoidMorning, night])).status).toBe(200);
    expect((await state(cookie, [night])).status).toBe(200);
    expect((await state(cookie, [night, { ...night, wish: 'avoided' }])).status).toBe(400);

    const stored = await request(app).get('/api/v1/preferences/me/shifts').set('Cookie', cookie);
    expect(stored.body.data).toEqual({ preferences: [night] });
    const [limits] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM user_preferences WHERE user_id = ?', [id]);
    expect(limits).toEqual([]);
  });

  it('needs a signed-in person', async () => {
    expect((await request(app).put('/api/v1/preferences/me/shifts').send({ preferences: [] })).status).toBe(401);
  });
});

/**
 * The skills catalogue against real MySQL.
 *
 * The refusal to delete a skill in use is the point, and it can only be proven
 * here: the counts come from correlated subqueries over `user_skills` and
 * `shift_skills`, and the danger being guarded against is a cascade the
 * database would perform happily.
 */
describe('skills catalogue runs against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  it("saves a person's skill once, at the last level given", async () => {
    const cookie = await authCookie();
    const name = `Airway ${tag()}`;
    const skill = await request(app).post('/api/v1/skills').set('Cookie', cookie).send({ name });
    const skillId = skill.body.data.id;
    const skillsOfUser = `/api/v1/employees/${userId}/skills`;
    for (const proficiencyLevel of [2, 4]) {
      const saved = await request(app).post(skillsOfUser).set('Cookie', cookie).send({ skillId, proficiencyLevel });
      expect(saved.status).toBe(201);
    }

    const held = await request(app).get(skillsOfUser).set('Cookie', cookie);
    expect(held.body.data.filter((s: { id: number }) => s.id === skillId)).toEqual([
      { id: skillId, name, description: null, proficiencyLevel: 4, validFrom: null, validUntil: null },
    ]);

    await request(app).delete(`${skillsOfUser}/${skillId}`).set('Cookie', cookie).expect(200);
    const after = await request(app).get(skillsOfUser).set('Cookie', cookie);
    expect(after.body.data.map((s: { id: number }) => s.id)).not.toContain(skillId);
  });

  it('creates, reads back with usage counts, and deletes when unused', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/skills')
      .set('Cookie', cookie)
      .send({ name: `Triage ${tag()}`, description: 'Assess and prioritise' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ employeeCount: 0, shiftRequirementCount: 0 });

    const removed = await request(app)
      .delete(`/api/v1/skills/${created.body.data.id}`)
      .set('Cookie', cookie);
    // Nothing references it, so deleting is safe and a typo is not permanent.
    expect(removed.status).toBe(200);
  });

  it('refuses a duplicate name rather than letting the unique key surface as a 500', async () => {
    const cookie = await authCookie();
    const name = `Duplicate ${tag()}`;
    expect((await request(app).post('/api/v1/skills').set('Cookie', cookie).send({ name })).status).toBe(201);
    const again = await request(app).post('/api/v1/skills').set('Cookie', cookie).send({ name });
    expect(again.status).toBe(409);
  });

  it('refuses to delete a skill an employee holds, and counts it', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/skills')
      .set('Cookie', cookie)
      .send({ name: `Held ${tag()}` });
    const skillId = created.body.data.id;
    await admin.query(`INSERT INTO user_skills (user_id, skill_id) VALUES (?, ?)`, [userId, skillId]);

    const read = await request(app).get(`/api/v1/skills/${skillId}`).set('Cookie', cookie);
    expect(read.body.data.employeeCount).toBe(1);

    // The foreign key cascades, so without this guard the delete would succeed
    // and strip the skill from the person holding it.
    const refused = await request(app).delete(`/api/v1/skills/${skillId}`).set('Cookie', cookie);
    expect(refused.status).toBe(409);
  });

  it('retires a skill and hides it from the active list', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/skills')
      .set('Cookie', cookie)
      .send({ name: `Retired ${tag()}` });
    const skillId = created.body.data.id;

    const retired = await request(app)
      .put(`/api/v1/skills/${skillId}`)
      .set('Cookie', cookie)
      .send({ isActive: false });
    expect(retired.status).toBe(200);
    expect(retired.body.data.isActive).toBe(false);

    const active = await request(app).get('/api/v1/skills?activeOnly=true').set('Cookie', cookie);
    expect(active.body.data.map((s: { id: number }) => s.id)).not.toContain(skillId);
    const all = await request(app).get('/api/v1/skills').set('Cookie', cookie);
    // Still there, because existing requirements naming it stay meaningful.
    expect(all.body.data.map((s: { id: number }) => s.id)).toContain(skillId);
  });
});

/**
 * The timeline against real MySQL.
 *
 * The scoping is a join through `departments.org_unit_id` and a recursive
 * subtree walk, so whether MySQL agrees about which rows a person may see is
 * exactly what has to be proven here — a mocked pool can only show the clause
 * was composed.
 */
describe('timeline runs against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  const bars = async (cookie: string, query = 'from=2033-04-01&to=2033-04-07') => {
    const res = await request(app).get(`/api/v1/timeline?${query}`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    return res.body.data;
  };

  let shiftId: number;

  beforeAll(async () => {
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2033-04-01', '2033-04-07', ?, 'published', ?)`,
      [`tl-${tag()}`, departmentId, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, '2033-04-02', '22:00:00', '06:00:00', 1, 3, 'open')`,
      [sc.insertId, departmentId]
    );
    shiftId = sh.insertId;
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [shiftId, userId]
    );
  });

  it('returns a lane and an overnight bar spanning midnight', async () => {
    const cookie = await authCookie();
    const data = await bars(cookie);

    const lane = data.lanes.find((l: { id: string }) => l.id === String(userId));
    expect(lane).toBeDefined();
    const bar = data.bars.find((b: { laneId: string }) => b.laneId === String(userId));
    // One interval ending the following morning, not two fragments and not a
    // bar that ends before it begins.
    expect(bar.start).toBe('2033-04-02T22:00:00.000Z');
    expect(bar.end).toBe('2033-04-03T06:00:00.000Z');
  });

  it('never returns pay, notes or absence information', async () => {
    const cookie = await authCookie();
    const data = await bars(cookie);
    const serialised = JSON.stringify(data);
    // The fixture admin has an hourly_rate of 20; if the projection ever
    // widened, this is where it would show.
    expect(serialised).not.toContain('hourly_rate');
    expect(serialised).not.toContain('hourlyRate');
    expect(Object.keys(data.bars[0]).sort()).toEqual(
      ['end', 'label', 'laneId', 'source', 'start', 'status']
    );
  });

  it('draws only the sources asked for', async () => {
    const cookie = await authCookie();
    const data = await bars(cookie, 'from=2033-04-01&to=2033-04-07&sources=on-call');
    // The shift above is a `shifts` bar, so asking only for on-call must not
    // return it.
    expect(data.bars).toEqual([]);
    expect(data.sources).toEqual(['on-call']);
  });

  it('rejects a range longer than a quarter', async () => {
    const cookie = await authCookie();
    const res = await request(app)
      .get('/api/v1/timeline?from=2033-01-01&to=2033-12-31')
      .set('Cookie', cookie);
    expect(res.status).toBe(400);
  });

  it('lists the sources', async () => {
    const cookie = await authCookie();
    const res = await request(app).get('/api/v1/timeline/sources').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(expect.arrayContaining(['shifts', 'on-call']));
  });
});

/**
 * Which schedule a new one continues from.
 *
 * The boundary read is SQL — a join on `schedules` plus an `OR sc.id = ?` — so
 * whether MySQL agrees about which rows it selects is exactly what has to be
 * proven here. The `0` sentinel for "no predecessor" in particular: a NULL
 * would make the comparison unknown and silently drop the branch, which a
 * mocked pool cannot show.
 */
describe('schedule predecessors run against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  const makeSchedule = async (
    start: string,
    end: string,
    status: string,
    previous: number | null = null
  ): Promise<number> => {
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by, previous_schedule_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [`pred-${tag()}`, start, end, departmentId, status, userId, previous]
    );
    return r.insertId;
  };

  it('lists candidates newest first, flagging the default', async () => {
    const cookie = await authCookie();
    const published = await makeSchedule('2040-03-01', '2040-03-31', 'published');
    const abandoned = await makeSchedule('2040-03-01', '2040-03-31', 'archived');
    const current = await makeSchedule('2040-04-01', '2040-04-30', 'draft');

    const res = await request(app)
      .get(`/api/v1/schedules/${current}/predecessor-candidates`)
      .set('Cookie', cookie);
    expect(res.status).toBe(200);

    const ids = res.body.data.map((c: { id: number }) => c.id);
    expect(ids).toEqual(expect.arrayContaining([published, abandoned]));
    // The abandoned generation is offered too — it is precisely what the
    // choice may be between — but the default is the published one.
    const byId = Object.fromEntries(res.body.data.map((c: { id: number }) => [c.id, c]));
    expect(byId[published].isDefault).toBe(true);
    expect(byId[abandoned].isDefault).toBe(false);
  });

  it('records a chosen predecessor and stops offering it as the default', async () => {
    const cookie = await authCookie();
    const published = await makeSchedule('2041-03-01', '2041-03-31', 'published');
    const abandoned = await makeSchedule('2041-03-01', '2041-03-31', 'archived');
    const current = await makeSchedule('2041-04-01', '2041-04-30', 'draft');

    const saved = await request(app)
      .put(`/api/v1/schedules/${current}`)
      .set('Cookie', cookie)
      .send({ previousScheduleId: abandoned });
    expect(saved.status).toBe(200);
    expect(saved.body.data.previousScheduleId).toBe(abandoned);

    const res = await request(app)
      .get(`/api/v1/schedules/${current}/predecessor-candidates`)
      .set('Cookie', cookie);
    const byId = Object.fromEntries(res.body.data.map((c: { id: number }) => [c.id, c]));
    expect(byId[abandoned].isCurrent).toBe(true);
    // Showing a default alongside an actual choice would suggest two answers.
    expect(byId[published].isDefault).toBe(false);

    // The form is filled from the list: without the choice, saving would clear it.
    const list = await request(app).get('/api/v1/schedules?startDate=2041-04-01&endDate=2041-04-30').set('Cookie', cookie);
    const listed = list.body.data.find((s: { id: number }) => s.id === current);
    expect(listed.previousScheduleId).toBe(abandoned);
  });

  it('refuses a predecessor from another department', async () => {
    const cookie = await authCookie();
    const [otherDept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, is_active) VALUES (?, 1)`,
      [`pred-dept-${tag()}`]
    );
    const [foreign] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2042-03-01', '2042-03-31', ?, 'published', ?)`,
      [`pred-foreign-${tag()}`, otherDept.insertId, userId]
    );
    const current = await makeSchedule('2042-04-01', '2042-04-30', 'draft');

    const res = await request(app)
      .put(`/api/v1/schedules/${current}`)
      .set('Cookie', cookie)
      .send({ previousScheduleId: foreign.insertId });
    // Continuity is about the same people.
    expect(res.status).toBe(409);
  });

  it('clears a choice back to the default', async () => {
    const cookie = await authCookie();
    const published = await makeSchedule('2043-03-01', '2043-03-31', 'published');
    const current = await makeSchedule('2043-04-01', '2043-04-30', 'draft', published);

    const cleared = await request(app)
      .put(`/api/v1/schedules/${current}`)
      .set('Cookie', cookie)
      .send({ previousScheduleId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.previousScheduleId).toBeNull();

    // Null restores the default rather than saying there is no predecessor,
    // so the published schedule is offered again as such.
    const res = await request(app)
      .get(`/api/v1/schedules/${current}/predecessor-candidates`)
      .set('Cookie', cookie);
    const byId = Object.fromEntries(res.body.data.map((c: { id: number }) => [c.id, c]));
    expect(byId[published].isDefault).toBe(true);
  });
});

// #1008: only POST /schedules checked the period, so a copy or a new date could
// put two live schedules of one department on the same days.
describe('the period rules hold for every way to place a schedule', () => {
  let dept: number;
  const insert = async (sql: string, params: (string | number | null)[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
  const makeSchedule = (start: string, end: string): Promise<number> =>
    insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('period', ?, ?, ?, 'draft', ?)`,
      [start, end, dept, delegateeId]
    );

  beforeEach(async () => {
    dept = await insert(`INSERT INTO departments (name, is_active) VALUES (?, 1)`, [
      `period-${Date.now()}${process.hrtime()[1]}`,
    ]);
  });

  it('copies onto a single day, and refuses an occupied or reversed period', async () => {
    const source = await makeSchedule('2045-01-01', '2045-01-31');
    const cookie = await authCookie();
    const duplicate = (startDate: string, endDate: string) =>
      request(app)
        .post(`/api/v1/schedules/${source}/duplicate`)
        .set('Cookie', cookie)
        .send({ name: 'copy', startDate, endDate });

    expect((await duplicate('2045-01-31', '2045-02-28')).status).toBe(409);
    expect((await duplicate('2045-02-02', '2045-02-01')).status).toBe(400);
    expect((await duplicate('2045-02-01', '2045-02-01')).status).toBe(201);
  });

  it('copies every skill requirement and names the caller as author', async () => {
    const source = await makeSchedule('2045-01-01', '2045-01-31');
    const shift = await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, '2045-01-03', '08:00:00', '16:00:00', 1, 3, 'open')`,
      [source, dept]
    );
    const skill = await insert(`INSERT INTO skills (name, is_active) VALUES (?, 1)`, [`period-${shift}`]);
    await insert(
      `INSERT INTO shift_skills (shift_id, skill_id, min_proficiency, min_qualified_level, min_qualified_staff)
       VALUES (?, ?, 2, 4, 1)`,
      [shift, skill]
    );

    const res = await request(app)
      .post(`/api/v1/schedules/${source}/duplicate`)
      .set('Cookie', await authCookie())
      .send({ name: 'copy', startDate: '2045-02-01', endDate: '2045-02-28' });

    expect(res.status).toBe(201);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT sc.created_by, DATE_FORMAT(s.date, '%Y-%m-%d') AS day,
              ss.skill_id, ss.min_proficiency, ss.min_qualified_level, ss.min_qualified_staff
         FROM schedules sc
         JOIN shifts s ON s.schedule_id = sc.id
         JOIN shift_skills ss ON ss.shift_id = s.id
        WHERE sc.id = ?`,
      [res.body.data.id]
    );
    expect(rows).toEqual([
      { created_by: userId, day: '2045-02-03', skill_id: skill, min_proficiency: 2, min_qualified_level: 4, min_qualified_staff: 1 },
    ]);
  });

  it('leaves out of a copy the shifts that do not fit, and refuses to move a schedule away from its shifts', async () => {
    const source = await makeSchedule('2045-01-01', '2045-01-31');
    for (const day of ['2045-01-28', '2045-01-29']) {
      await insert(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, ?, '08:00:00', '16:00:00', 1, 3, 'open')`,
        [source, dept, day]
      );
    }
    const cookie = await authCookie();
    const copy = await request(app)
      .post(`/api/v1/schedules/${source}/duplicate`)
      .set('Cookie', cookie)
      .send({ name: 'copy', startDate: '2045-02-01', endDate: '2045-02-28' });
    expect(copy.status).toBe(201);
    expect(copy.body.data.skippedShifts).toBe(1);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT DATE_FORMAT(date, '%Y-%m-%d') AS day FROM shifts WHERE schedule_id = ?`,
      [copy.body.data.id]
    );
    expect(rows).toEqual([{ day: '2045-02-28' }]);

    const move = (dates: object) =>
      request(app).put(`/api/v1/schedules/${source}`).set('Cookie', cookie).send(dates);
    expect((await move({ endDate: '2045-01-28' })).status).toBe(409);
    expect((await move({ startDate: '2045-01-29' })).status).toBe(409);
    expect((await move({ startDate: '2045-01-28', endDate: '2045-01-29' })).status).toBe(200);
  });

  it('refuses to move a schedule onto another, and lets it overlap only itself', async () => {
    await makeSchedule('2045-01-01', '2045-01-31');
    const moved = await makeSchedule('2045-02-01', '2045-02-28');
    const cookie = await authCookie();
    const move = (dates: { startDate?: string; endDate?: string }) =>
      request(app).put(`/api/v1/schedules/${moved}`).set('Cookie', cookie).send(dates);

    expect((await move({ startDate: '2045-01-31' })).status).toBe(409);
    // Each date alone passes the request schema; the pair is what is wrong.
    expect((await move({ endDate: '2045-01-15' })).status).toBe(409);
    expect((await move({ startDate: '2045-02-02', endDate: '2045-03-05' })).status).toBe(200);
  });
});

/**
 * Replanning a published schedule end to end.
 *
 * The removal half is what only real MySQL proves. The old persist path was
 * `INSERT IGNORE` and nothing else, so an assignment the optimizer dropped
 * survived the run and `brokenCommitments` described a removal that never
 * happened. Applying a proposal has to actually delete, and a mocked pool can
 * only show the statement was composed.
 */
describe('replanning a published schedule', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  const publishedScheduleWithShift = async () => {
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE(), CURDATE() + INTERVAL 7 DAY, ?, 'published', ?)`,
      [`replan-${tag()}`, departmentId, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL 3 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [sc.insertId, departmentId]
    );
    return { scheduleId: sc.insertId, shiftId: sh.insertId };
  };

  const proposal = async (
    scheduleId: number,
    payload: Record<string, unknown>,
    status = 'pending'
  ): Promise<number> => {
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedule_replan_proposals (schedule_id, proposed_by, status, engine, payload)
       VALUES (?, ?, ?, 'greedy', ?)`,
      [scheduleId, userId, status, JSON.stringify(payload)]
    );
    return r.insertId;
  };

  /** A person of their own: a plan's people must be free, and the shared ones hold shifts from earlier tests. */
  const makeUser = async (name: string): Promise<number> => {
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Replan', ?, 1)`,
      [`replan-${name}-${tag()}@example.com`, name]
    );
    return r.insertId;
  };

  const assignedUsers = async (scheduleId: number): Promise<number[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT sa.user_id FROM shift_assignments sa
         JOIN shifts s ON s.id = sa.shift_id
        WHERE s.schedule_id = ? ORDER BY sa.user_id`,
      [scheduleId]
    );
    return rows.map((r) => r.user_id as number);
  };

  it('applies a plan by removing what it leaves out and adding what it introduces', async () => {
    const cookie = await authCookie();
    const { scheduleId, shiftId } = await publishedScheduleWithShift();
    const [replacement] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Replan', 'Target', 1)`,
      [`replan-${tag()}@example.com`]
    );
    const [removed] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Replan', 'Removed', 1)`,
      [`replan-out-${tag()}@example.com`]
    );
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status, is_pinned)
       VALUES (?, ?, 'pending', 1)`,
      [shiftId, removed.insertId]
    );

    const id = await proposal(scheduleId, {
      assignments: [{ shiftId, userId: replacement.insertId }],
      brokenCommitments: [{ userId: removed.insertId, shiftId }],
      keptCommitments: 0,
      totalShifts: 1,
    });

    const applied = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/replan-proposals/${id}/apply`)
      .set('Cookie', cookie)
      .send({ reason: 'Approved' });
    expect(applied.status).toBe(200);
    expect(applied.body.data).toMatchObject({ inserted: 1, removed: 1 });

    // The schedule is now exactly the plan. The removal is the half that never
    // used to happen, which is what made `brokenCommitments` describe people
    // who were in fact still assigned.
    expect(await assignedUsers(scheduleId)).toEqual([replacement.insertId]);

    // Both people have been told, in the same commit as the change.
    const [notes] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, body, link FROM notifications WHERE type = 'shift.changed' AND user_id IN (?, ?) ORDER BY id`,
      [removed.insertId, replacement.insertId]
    );
    expect(notes).toEqual([
      { user_id: removed.insertId, body: expect.stringMatching(/^No longer assigned to you: .* 09:00–17:00\.$/), link: '/my-shifts' },
      { user_id: replacement.insertId, body: expect.stringMatching(/^Assigned to you: .* 09:00–17:00\.$/), link: '/my-shifts' },
    ]);

    // One audit row per broken commitment, attributed to the approver.
    const [audits] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id FROM audit_logs WHERE action = 'schedule.commitment_broken'`
    );
    expect(audits).toEqual([{ user_id: userId }]);
  });

  it('cancels, rather than deletes, an assignment that a swap refers to', async () => {
    const { scheduleId, shiftId } = await publishedScheduleWithShift();
    const leaver = await makeUser('leaver');
    const stayer = await makeUser('stayer');
    const assign = async (person: number): Promise<number> => {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
        [shiftId, person]
      );
      return r.insertId;
    };
    await admin.query(
      `INSERT INTO shift_swap_requests
         (requester_user_id, requester_assignment_id, target_user_id, target_assignment_id, status)
       VALUES (?, ?, ?, ?, 'approved')`,
      [leaver, await assign(leaver), stayer, await assign(stayer)]
    );
    const id = await proposal(scheduleId, {
      assignments: [{ shiftId, userId: stayer }],
      brokenCommitments: [],
      keptCommitments: 1,
      totalShifts: 1,
    });

    const applied = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/replan-proposals/${id}/apply`)
      .set('Cookie', await authCookie())
      .send({});

    expect(applied.status).toBe(200);
    expect(applied.body.data).toMatchObject({ inserted: 0, removed: 1 });
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT user_id, status FROM shift_assignments WHERE shift_id = ? ORDER BY user_id',
      [shiftId]
    );
    expect(rows).toEqual([
      { user_id: leaver, status: 'cancelled' },
      { user_id: stayer, status: 'confirmed' },
    ]);
  });

  it('puts back a person whose assignment was cancelled (#1169)', async () => {
    const { scheduleId, shiftId } = await publishedScheduleWithShift();
    const person = await makeUser('returning');
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status, confirmed_at, notes)
       VALUES (?, ?, 'cancelled', NOW(), 'old')`,
      [shiftId, person]
    );
    const id = await proposal(scheduleId, {
      assignments: [{ shiftId, userId: person }],
      brokenCommitments: [],
      keptCommitments: 0,
      totalShifts: 1,
    });

    const applied = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/replan-proposals/${id}/apply`)
      .set('Cookie', await authCookie())
      .send({});
    expect({ status: applied.status, error: applied.body.error }).toEqual({ status: 200 });
    expect(applied.body.data).toMatchObject({ inserted: 1, removed: 0 });
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT status, is_pinned, confirmed_at, notes, assigned_by FROM shift_assignments WHERE shift_id = ?',
      [shiftId]
    );
    expect(rows).toEqual([
      { status: 'pending', is_pinned: 1, confirmed_at: null, notes: null, assigned_by: userId },
    ]);
  });

  it('refuses the whole plan when a shift it names has gone', async () => {
    const cookie = await authCookie();
    const { scheduleId, shiftId } = await publishedScheduleWithShift();
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`,
      [shiftId, userId]
    );
    const id = await proposal(scheduleId, {
      assignments: [{ shiftId: 999999, userId }],
      brokenCommitments: [],
      keptCommitments: 0,
      totalShifts: 1,
    });

    const res = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/replan-proposals/${id}/apply`)
      .set('Cookie', cookie)
      .send({});
    expect(res.status).toBe(409);

    // Refused whole: nothing removed, and the claim that opened the
    // transaction must not leave the proposal marked applied.
    expect(await assignedUsers(scheduleId)).toEqual([userId]);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT status FROM schedule_replan_proposals WHERE id = ?',
      [id]
    );
    expect(rows[0].status).toBe('pending');
  });

  it('cannot decide the same proposal twice', async () => {
    const cookie = await authCookie();
    const { scheduleId } = await publishedScheduleWithShift();
    const id = await proposal(scheduleId, {
      assignments: [],
      brokenCommitments: [],
      keptCommitments: 0,
      totalShifts: 0,
    });

    const first = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/replan-proposals/${id}/reject`)
      .set('Cookie', cookie)
      .send({ reason: 'Too disruptive' });
    expect(first.status).toBe(200);
    const [entries] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, justification FROM audit_logs WHERE action = 'schedule.replan_reject' AND entity_id = ?`,
      [scheduleId]
    );
    expect(entries).toEqual([{ user_id: userId, justification: 'Too disruptive' }]);

    const second = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/replan-proposals/${id}/apply`)
      .set('Cookie', cookie)
      .send({});
    expect(second.status).toBe(409);
  });

  it('refuses a proposal belonging to a different schedule', async () => {
    const cookie = await authCookie();
    const mine = await publishedScheduleWithShift();
    const other = await publishedScheduleWithShift();
    const id = await proposal(other.scheduleId, {
      assignments: [],
      brokenCommitments: [],
      keptCommitments: 0,
      totalShifts: 0,
    });

    // Without this check the schedule segment would be decoration.
    const res = await request(app)
      .post(`/api/v1/schedules/${mine.scheduleId}/replan-proposals/${id}/apply`)
      .set('Cookie', cookie)
      .send({});
    expect(res.status).toBe(404);
  });

  it('lists proposals for a schedule with their payload parsed', async () => {
    const cookie = await authCookie();
    const { scheduleId } = await publishedScheduleWithShift();
    await proposal(scheduleId, {
      assignments: [],
      brokenCommitments: [],
      keptCommitments: 0,
      totalShifts: 0,
    });

    const res = await request(app)
      .get(`/api/v1/schedules/${scheduleId}/replan-proposals`)
      .set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    // The JSON column comes back parsed by the driver rather than as a string;
    // the mapper accepts either, and this is the shape that actually arrives.
    expect(res.body.data[0].payload).toHaveProperty('assignments');
  });
});

/**
 * Publishing turns assignments into commitments.
 *
 * `is_pinned` is what the optimizer reads to know an assignment must be
 * planned around rather than reconsidered, and for a while nothing wrote it:
 * the migration backfilled schedules already published, so the machinery
 * worked exactly once, for rows that predated it. Every schedule published
 * afterwards handed the optimizer an empty pinned set.
 *
 * Asserting on the column alone would not have caught that — the column was
 * always correct. Only going through the endpoint shows it.
 */
describe('publishing commits the schedule', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  /**
   * A fresh person per case. Reusing a fixture user makes these tests fail
   * each other: every shift here is the same slot, so a second assignment of
   * the same person is a legitimate 409 from conflict detection and says
   * nothing about pinning.
   */
  const freshUser = async (): Promise<number> => {
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Pin', 'Target', 1)`,
      [`pin-${tag()}@example.com`]
    );
    await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`, [
      r.insertId,
      departmentId,
    ]);
    return r.insertId;
  };

  const draftWithAssignment = async (status = 'pending') => {
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE(), CURDATE() + INTERVAL 7 DAY, ?, 'draft', ?)`,
      [`pin-${tag()}`, departmentId, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL 2 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [sc.insertId, departmentId]
    );
    const [sa] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, ?)`,
      [sh.insertId, await freshUser(), status]
    );
    return { scheduleId: sc.insertId, shiftId: sh.insertId, assignmentId: sa.insertId };
  };

  const isPinned = async (assignmentId: number): Promise<boolean> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT is_pinned FROM shift_assignments WHERE id = ?',
      [assignmentId]
    );
    return Boolean(rows[0].is_pinned);
  };

  it('pins the live assignments of a schedule it publishes', async () => {
    const cookie = await authCookie();
    const { scheduleId, assignmentId } = await draftWithAssignment();
    expect(await isPinned(assignmentId)).toBe(false);

    const published = await request(app)
      .patch(`/api/v1/schedules/${scheduleId}/publish`)
      .set('Cookie', cookie);
    expect(published.status).toBe(200);

    expect(await isPinned(assignmentId)).toBe(true);
  });

  it('leaves a cancelled assignment unpinned', async () => {
    const cookie = await authCookie();
    const { scheduleId, assignmentId } = await draftWithAssignment('cancelled');

    await request(app).patch(`/api/v1/schedules/${scheduleId}/publish`).set('Cookie', cookie);

    // Nobody is relying on work they are not doing, and pinning it would ask
    // the optimizer to preserve it.
    expect(await isPinned(assignmentId)).toBe(false);
  });

  it('pins an assignment added to an already published schedule', async () => {
    const cookie = await authCookie();
    const { scheduleId, shiftId } = await draftWithAssignment();
    await request(app).patch(`/api/v1/schedules/${scheduleId}/publish`).set('Cookie', cookie);

    const added = await request(app)
      .post('/api/v1/assignments')
      .set('Cookie', cookie)
      .send({ shiftId, userId: await freshUser() });
    expect(added.status).toBe(201);

    // Adding someone to a live schedule tells them, which is the whole meaning
    // of the pin. The status is read in the INSERT itself, so this proves
    // MySQL evaluates the correlated comparison the way the code assumes.
    expect(await isPinned(added.body.data.id)).toBe(true);
  });

  it('leaves an assignment on a draft schedule unpinned', async () => {
    const cookie = await authCookie();
    const { shiftId } = await draftWithAssignment();

    const added = await request(app)
      .post('/api/v1/assignments')
      .set('Cookie', cookie)
      .send({ shiftId, userId: await freshUser() });
    expect(added.status).toBe(201);

    // A draft is a proposal; nobody has been told, so the optimizer stays free
    // to move it.
    expect(await isPinned(added.body.data.id)).toBe(false);
  });
});

/**
 * Pairing rules against real MySQL.
 *
 * Every rejection this service performs is a statement about rows that already
 * exist, decided by a two-directional lookup. A mocked pool can only show the
 * lookup was issued with the right parameters; whether MySQL returns the
 * reverse row — which is what makes `apart` symmetric and what makes the
 * contradiction check work at all — can only be proven here.
 */
describe('pairing rules run against the real schema', () => {
  const cleanup = async () => {
    await admin.query('DELETE FROM employee_pairings');
  };

  beforeEach(cleanup);

  it('creates a rule and returns it with both people named', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: delegateeId, kind: 'requires', reason: 'Supervision' });

    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      userId,
      otherUserId: delegateeId,
      kind: 'requires',
      reason: 'Supervision',
    });
    // The join is the point: a rule is unreadable as two bare ids.
    expect(created.body.data.otherUserName).toContain('Delegatee');
  });

  it('finds a rule from either side of it', async () => {
    const cookie = await authCookie();
    await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: delegateeId, kind: 'apart' });

    // Filtering on `user_id` alone would make this rule invisible to the
    // person named second, whose constraint it equally is.
    const seen = await request(app)
      .get(`/api/v1/employee-pairings?userId=${delegateeId}`)
      .set('Cookie', cookie);
    expect(seen.status).toBe(200);
    expect(seen.body.data).toHaveLength(1);
  });

  it('rejects the same `apart` rule recorded in reverse', async () => {
    const cookie = await authCookie();
    const first = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: delegateeId, kind: 'apart' });
    expect(first.status).toBe(201);

    // The unique key is on the ORDERED pair, so the database would happily
    // store this. `apart` means the same thing read either way, and two rows
    // saying it is a duplicate the schema cannot express.
    const reversed = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId: delegateeId, otherUserId: userId, kind: 'apart' });
    expect(reversed.status).toBe(409);
  });

  it('allows a mutual `requires`, which is how a symmetric pairing is expressed', async () => {
    const cookie = await authCookie();
    const first = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: delegateeId, kind: 'requires' });
    expect(first.status).toBe(201);

    // Reads like a deadlock and is not one: `a <= b` and `b <= a` means
    // `a == b`, so both work the shift or neither. The migration documents two
    // rows as the way to say "these two always work together".
    const back = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId: delegateeId, otherUserId: userId, kind: 'requires' });
    expect(back.status).toBe(201);
  });

  it('rejects the opposite rule between the same two people', async () => {
    const cookie = await authCookie();
    await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: delegateeId, kind: 'requires' });

    // Together these say one person may only work shifts the other works and
    // may never share a shift with them: unschedulable, permanently.
    const contradiction = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId: delegateeId, otherUserId: userId, kind: 'apart' });
    expect(contradiction.status).toBe(409);
  });

  it('rejects a rule naming someone who does not exist', async () => {
    const cookie = await authCookie();
    // The foreign key would catch this too, as an unclassified 500.
    const res = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: 999999, kind: 'apart' });
    expect(res.status).toBe(400);
  });

  it('edits the reason and deletes the rule', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/employee-pairings')
      .set('Cookie', cookie)
      .send({ userId, otherUserId: delegateeId, kind: 'apart', reason: 'Initial' });
    const id = created.body.data.id;

    const edited = await request(app)
      .put(`/api/v1/employee-pairings/${id}`)
      .set('Cookie', cookie)
      .send({ reason: null });
    expect(edited.status).toBe(200);
    expect(edited.body.data.reason).toBeNull();

    const removed = await request(app).delete(`/api/v1/employee-pairings/${id}`).set('Cookie', cookie);
    expect(removed.status).toBe(200);
    const gone = await request(app).get(`/api/v1/employee-pairings/${id}`).set('Cookie', cookie);
    expect(gone.status).toBe(404);
  });
});

/**
 * Employment contracts against real MySQL.
 *
 * The effective-dated resolution is the reason this entity exists, and it is
 * expressed in SQL (a date-range overlap with `COALESCE(effective_to,
 * '9999-12-31')`). A mocked pool can only show the string was composed;
 * whether MySQL agrees about which rows overlap is exactly what has to be
 * proven here.
 */
describe('employment contracts run against the real schema', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  it('creates, assigns and reads back a contract history', async () => {
    const cookie = await authCookie();

    const created = await request(app)
      .post('/api/v1/employment-contracts')
      .set('Cookie', cookie)
      .send({
        name: `Part time ${tag()}`,
        maxHoursPerWeek: 20,
        maxHoursPerDay: 6,
        maxConsecutiveDays: 3,
        minHoursBetweenShifts: 11,
      });
    expect(created.status).toBe(201);
    const contractId = created.body.data.id;

    const assigned = await request(app)
      .post(`/api/v1/employment-contracts/users/${userId}`)
      .set('Cookie', cookie)
      .send({ contractId, effectiveFrom: '2040-01-01', effectiveTo: '2040-06-30' });
    expect(assigned.status).toBe(201);

    const history = await request(app)
      .get(`/api/v1/employment-contracts/users/${userId}`)
      .set('Cookie', cookie);
    expect(history.status).toBe(200);
    expect(history.body.data.some((a: { contractId: number }) => a.contractId === contractId)).toBe(true);
  });

  it('rejects an overlapping period rather than storing two contracts at once', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/employment-contracts')
      .set('Cookie', cookie)
      .send({ name: `Overlap ${tag()}`, maxHoursPerWeek: 30 });
    const contractId = created.body.data.id;

    const first = await request(app)
      .post(`/api/v1/employment-contracts/users/${userId}`)
      .set('Cookie', cookie)
      .send({ contractId, effectiveFrom: '2041-01-01', effectiveTo: '2041-12-31' });
    expect(first.status).toBe(201);

    // Half-overlapping: starts inside the first period. MySQL has no exclusion
    // constraint, so this is the service's own check running against real rows.
    const clash = await request(app)
      .post(`/api/v1/employment-contracts/users/${userId}`)
      .set('Cookie', cookie)
      .send({ contractId, effectiveFrom: '2041-06-01', effectiveTo: '2042-01-31' });
    expect(clash.status).toBe(400);
  });

  it('keeps a person on a contract made inactive, and puts nobody new on it', async () => {
    const cookie = await authCookie();
    const newContract = async (): Promise<number> => {
      const created = await request(app).post('/api/v1/employment-contracts').set('Cookie', cookie)
        .send({ name: `Inactive ${tag()}`, maxHoursPerWeek: 30 });
      return created.body.data.id;
    };
    const [current, other] = [await newContract(), await newContract()];
    const path = `/api/v1/employment-contracts/users/${userId}`;
    const period = { effectiveFrom: '2043-01-01', effectiveTo: '2043-12-31' };
    const assigned = await request(app).post(path).set('Cookie', cookie).send({ contractId: current, ...period });
    expect(assigned.status).toBe(201);
    for (const id of [current, other]) {
      const off = await request(app).put(`/api/v1/employment-contracts/${id}`).set('Cookie', cookie).send({ isActive: false });
      expect(off.status).toBe(200);
    }

    const again = await request(app).post(path).set('Cookie', cookie)
      .send({ contractId: current, effectiveFrom: '2044-01-01', effectiveTo: '2044-06-30' });
    expect(again.status).toBe(409);
    const row = `${path}/${assigned.body.data.id}`;
    const change = await request(app).put(row).set('Cookie', cookie).send({ contractId: other, ...period });
    expect(change.status).toBe(409);
    const ended = await request(app).put(row).set('Cookie', cookie)
      .send({ contractId: current, ...period, effectiveTo: '2043-06-30' });
    expect(ended.status).toBe(200);
  });

  it('replaces an open contract on a date, then corrects and removes the new one', async () => {
    const cookie = await authCookie();
    const created = await request(app)
      .post('/api/v1/employment-contracts')
      .set('Cookie', cookie)
      .send({ name: `Open ended ${tag()}`, maxHoursPerWeek: 35 });
    const contractId = created.body.data.id;

    const open = await request(app)
      .post(`/api/v1/employment-contracts/users/${userId}`)
      .set('Cookie', cookie)
      .send({ contractId, effectiveFrom: '2045-01-01' });
    expect(open.status).toBe(201);

    const path = `/api/v1/employment-contracts/users/${userId}`;
    const periods = async () => {
      const { body } = await request(app).get(path).set('Cookie', cookie);
      return body.data
        .filter((a: { contractId: number }) => a.contractId === contractId)
        .map((a: { effectiveFrom: string; effectiveTo: string | null }) => [a.effectiveFrom, a.effectiveTo]);
    };

    // Nothing is ended when the new contract cannot be saved.
    const unknown = await request(app).post(path).set('Cookie', cookie)
      .send({ contractId: 999999, effectiveFrom: '2046-01-01' });
    expect(unknown.status).toBe(422);
    expect(await periods()).toEqual([['2045-01-01', null]]);

    const later = await request(app).post(path).set('Cookie', cookie)
      .send({ contractId, effectiveFrom: '2046-01-01' });
    expect(later.status).toBe(201);
    expect(await periods()).toEqual([['2046-01-01', null], ['2045-01-01', '2045-12-31']]);

    const row = `${path}/${later.body.data.id}`;
    const clash = await request(app).put(row).set('Cookie', cookie).send({ contractId, effectiveFrom: '2045-12-31' });
    expect(clash.status).toBe(400);
    const ended = await request(app).put(row).set('Cookie', cookie)
      .send({ contractId, effectiveFrom: '2046-02-01', effectiveTo: '2046-06-30' });
    expect(ended.status).toBe(200);
    expect(await periods()).toEqual([['2046-02-01', '2046-06-30'], ['2045-01-01', '2045-12-31']]);

    // Under another person's path the assignment does not exist.
    const elsewhere = `/api/v1/employment-contracts/users/${delegateeId}/${later.body.data.id}`;
    expect((await request(app).delete(elsewhere).set('Cookie', cookie)).status).toBe(404);
    expect((await request(app).delete(row).set('Cookie', cookie)).status).toBe(200);
    expect(await periods()).toEqual([['2045-01-01', '2045-12-31']]);

    const [audit] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT action FROM audit_logs
        WHERE entity_type = 'user' AND entity_id = ? AND action LIKE 'contract_assignment.%'
        ORDER BY id DESC LIMIT 4`,
      [userId]
    );
    expect(audit.map((entry) => entry.action)).toEqual([
      'contract_assignment.delete',
      'contract_assignment.update',
      'contract_assignment.create',
      'contract_assignment.create',
    ]);
  });
});

describe('TOTP two-factor authentication against the real schema (#899)', () => {
  const PASSWORD = 'itest-totp-password-1';

  // Codes are derived from one fixed instant so the test controls which time
  // step each code belongs to. Starting near the end of a step could let the
  // clock cross into the next one mid-test and push the oldest code out of
  // the ±1 window, so wait for a fresh step first.
  const freshStep = async (): Promise<number> => {
    const into = Math.floor(Date.now() / 1000) % 30;
    if (into > 20) await new Promise((r) => setTimeout(r, (31 - into) * 1000));
    return Math.floor(Date.now() / 1000);
  };

  it('accepts a code once, rejects its replay, and lets a newer code disable the method', async () => {
    const email = `itest-totp-${Date.now()}@example.com`;
    await admin.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Totp', 'User', 1)`,
      [email, await bcrypt.hash(PASSWORD, 4)]
    );
    const cookie = await loginCookie(email, PASSWORD);

    const setup = await request(app).post('/api/v1/auth/2fa/setup').set('Cookie', cookie).send({ methodType: 'totp' });
    expect(setup.status).toBe(200);
    const secret = setup.body.data.secret as string;

    const now = await freshStep();
    const previous = totp(secret, { nowSeconds: now - 30 });
    const current = totp(secret, { nowSeconds: now });

    const enable = await request(app).post('/api/v1/auth/2fa/enable').set('Cookie', cookie).send({ methodType: 'totp', code: previous });
    expect(enable.status).toBe(200);

    const first = await request(app).post('/api/v1/auth/2fa/verify').set('Cookie', cookie).send({ methodType: 'totp', code: previous });
    expect(first.body.data).toEqual({ valid: true });

    const replay = await request(app).post('/api/v1/auth/2fa/verify').set('Cookie', cookie).send({ methodType: 'totp', code: previous });
    expect(replay.body.data).toEqual({ valid: false });

    const disable = await request(app).post('/api/v1/auth/2fa/disable').set('Cookie', cookie).send({ methodType: 'totp', code: current });
    expect(disable.status).toBe(200);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM two_factor_methods tf JOIN users u ON u.id = tf.user_id WHERE u.email = ? AND tf.method_type = 'totp'`,
      [email]
    );
    expect(rows[0].n).toBe(0);
  });

  it('refuses setup on an enabled method with 409 and leaves 2FA enabled (#817)', async () => {
    // Setup used to upsert `enabled = 0` with a fresh secret, so a stolen
    // session could turn 2FA off without the code /2fa/disable demands — and
    // lock the owner out by enrolling its own authenticator.
    const email = `itest-totp-resetup-${Date.now()}@example.com`;
    await admin.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Totp', 'Resetup', 1)`,
      [email, await bcrypt.hash(PASSWORD, 4)]
    );
    const cookie = await loginCookie(email, PASSWORD);

    const setup = await request(app).post('/api/v1/auth/2fa/setup').set('Cookie', cookie).send({ methodType: 'totp' });
    const secret = setup.body.data.secret as string;
    const enable = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .set('Cookie', cookie)
      .send({ methodType: 'totp', code: totp(secret, { nowSeconds: Math.floor(Date.now() / 1000) }) });
    expect(enable.status).toBe(200);
    const [before] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT tf.secret_data FROM two_factor_methods tf JOIN users u ON u.id = tf.user_id WHERE u.email = ?`,
      [email]
    );

    const again = await request(app).post('/api/v1/auth/2fa/setup').set('Cookie', cookie).send({ methodType: 'totp' });
    expect(again.status).toBe(409);
    expectErrorEnvelope(again.body);
    expect(again.body.data).toBeUndefined();

    const [after] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT tf.enabled, tf.secret_data FROM two_factor_methods tf JOIN users u ON u.id = tf.user_id WHERE u.email = ?`,
      [email]
    );
    expect(after).toHaveLength(1);
    expect(after[0].enabled).toBe(1);
    expect(after[0].secret_data).toEqual(before[0].secret_data);

    // Backstop: even a provider call that slips past the dispatcher's check
    // (a race with a concurrent enable) cannot disable or re-key the row.
    const { TotpProvider } = require('../../services/TotpProvider');
    const { database } = require('../../config/database');
    const [[owner]] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM users WHERE email = ?', [email]);
    await new TotpProvider(database.getPool()).beginSetup(owner.id, email);
    const [raced] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT enabled, secret_data FROM two_factor_methods WHERE user_id = ?`,
      [owner.id]
    );
    expect(raced[0].enabled).toBe(1);
    expect(raced[0].secret_data).toEqual(before[0].secret_data);
  });

  // The test server sends no email, so neither factor can answer (#1290).
  it.each(['webauthn', 'email'])('signs in once with a recovery code when %s is the only factor', async (methodType) => {
    const email = `itest-recovery-${methodType}-${Date.now()}@example.com`;
    const code = 'ABCDE-FGHIJ';
    const [{ insertId }] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active, two_factor_recovery_codes)
       VALUES (?, ?, 'Recovery', 'User', 1, ?)`,
      [email, await bcrypt.hash(PASSWORD, 4), JSON.stringify([await bcrypt.hash(code, 4)])]
    );
    await admin.query(`INSERT INTO two_factor_methods (user_id, method_type, enabled) VALUES (?, ?, 1)`, [insertId, methodType]);
    const signIn = () => request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD, code, methodType });

    expect((await signIn()).status).toBe(200);
    const again = await signIn();
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('TWO_FACTOR_INVALID');
  });

  it('adds another method only with a code from an enabled one (#912)', async () => {
    const email = `itest-second-factor-${Date.now()}@example.com`;
    await admin.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Second', 'Factor', 1)`,
      [email, await bcrypt.hash(PASSWORD, 4)]
    );
    const cookie = await loginCookie(email, PASSWORD);
    const post = (path: string, body: object) => request(app).post(`/api/v1/auth/2fa/${path}`).set('Cookie', cookie).send(body);
    const pending = async (): Promise<number> => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS n FROM two_factor_methods tf JOIN users u ON u.id = tf.user_id WHERE u.email = ? AND tf.enabled = 0`,
        [email]
      );
      return Number(rows[0].n);
    };

    // A passkey setup started before there is any factor needs no proof, and
    // must not survive the first one being enabled.
    expect((await post('setup', { methodType: 'webauthn' })).status).toBe(200);
    const secret = (await post('setup', { methodType: 'totp' })).body.data.secret as string;
    const now = await freshStep();
    const enable = await post('enable', { methodType: 'totp', code: totp(secret, { nowSeconds: now - 30 }) });
    expect(enable.status).toBe(200);
    expect(await pending()).toBe(0);

    expect((await post('setup', { methodType: 'webauthn' })).status).toBe(403);
    expect((await post('setup', { methodType: 'webauthn', currentCode: '000000' })).status).toBe(403);
    expect(await pending()).toBe(0);

    const current = totp(secret, { nowSeconds: now });
    expect((await post('setup', { methodType: 'webauthn', currentCode: current })).status).toBe(200);
    const [recoveryCode] = enable.body.data.recoveryCodes as string[];
    expect((await post('setup', { methodType: 'webauthn', currentCode: recoveryCode })).status).toBe(200);
    expect(await pending()).toBe(1);
  });
});

describe('database constraint violations are typed errors (#938)', () => {
  const setShift = async (body: object) =>
    request(app).put(`/api/v1/shifts/${shiftId}`).set('Cookie', await authCookie()).send(body);

  it('answers 422 when a referenced record does not exist', async () => {
    const res = await request(app)
      .post(`/api/v1/employment-contracts/users/${userId}`)
      .set('Cookie', await authCookie())
      .send({ contractId: 999999, effectiveFrom: '2035-01-01', effectiveTo: '2035-01-31' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('REFERENCE_NOT_FOUND');
  });

  it('answers 400 when a partial update contradicts the stored row', async () => {
    const res = await setShift({ minStaff: 23 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('CONSTRAINT_VIOLATION');
  });

  it('counts a skill named twice once', async () => {
    const [skill] = await admin.query<mysql.ResultSetHeader>("INSERT INTO skills (name) VALUES ('Named twice')");
    const res = await request(app).post('/api/v1/users').set('Cookie', await authCookie()).send({
      email: 'named-twice@example.com',
      password: 'itest-password-123',
      firstName: 'Named',
      lastName: 'Twice',
      orgUnitId,
      skillIds: [skill.insertId, skill.insertId],
    });
    expect(res.status).toBe(201);
  });

  it('rejects an assignment status the column does not know', async () => {
    const res = await request(app)
      .put('/api/v1/assignments/1')
      .set('Cookie', await authCookie())
      .send({ status: 'no-such-status' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('dates and moments of the calendar (#936, #900)', () => {
  /** CI runs this suite east of UTC, where a DATE read as a moment becomes the day before (#1248). */
  it('sends a calendar day as it is stored', async () => {
    const cookie = await authCookie();
    const [schedule] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('Calendar days', '2047-07-29', '2047-08-04', ?, 'published', ?)`,
      [departmentId, userId]
    );
    const [shift] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, '2047-07-30', '09:00:00', '17:00:00', 1, 1, 'open')`,
      [schedule.insertId, departmentId]
    );
    const [assignment] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [shift.insertId, userId]
    );
    const read = async (path: string) => (await request(app).get(`/api/v1${path}`).set('Cookie', cookie)).body.data;

    const period = { startDate: '2047-07-29', endDate: '2047-08-04' };
    expect(await read(`/schedules/${schedule.insertId}`)).toMatchObject(period);
    expect(await read('/schedules')).toContainEqual(expect.objectContaining({ id: schedule.insertId, ...period }));
    expect(await read(`/shifts/${shift.insertId}`)).toMatchObject({ date: '2047-07-30' });
    expect(await read(`/assignments/${assignment.insertId}`)).toMatchObject({ shiftDate: '2047-07-30' });
    expect(await read(`/assignments/user/${userId}`)).toContainEqual(
      expect.objectContaining({ id: assignment.insertId, shiftDate: '2047-07-30' })
    );
  });

  it('refuses to offer a shift of yesterday', async () => {
    const [shift] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() - INTERVAL 1 DAY, '09:00:00', '17:00:00', 1, 1, 'open')`,
      [scheduleId, departmentId]
    );
    const [assignment] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [shift.insertId, userId]
    );
    const res = await request(app)
      .post('/api/v1/shift-swap/open')
      .set('Cookie', await authCookie())
      .send({ assignmentId: assignment.insertId });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('Cannot offer a shift that has already passed');
  });

  it('stores the expiry of a role grant at the moment the request names', async () => {
    const cookie = await authCookie();
    const [role] = await admin.query<mysql.ResultSetHeader>("INSERT INTO roles (name) VALUES ('Expiring role')");
    const grant = (expiresAt: string) =>
      request(app)
        .post(`/api/v1/roles/users/${delegateeId}`)
        .set('Cookie', cookie)
        .send({ roleId: role.insertId, expiresAt });

    expect((await grant('2031-12-31T18:00:00+01:00')).status).toBe(201);
    const roles = await request(app).get(`/api/v1/roles/users/${delegateeId}`).set('Cookie', cookie);
    expect(roles.body.data).toContainEqual(
      expect.objectContaining({ roleId: role.insertId, expiresAt: '2031-12-31T17:00:00.000Z' })
    );

    // Not a moment, no such day, and past the last moment a TIMESTAMP holds.
    for (const expiresAt of ['next tuesday', '2031-02-29T00:00:00Z', '2040-01-01T00:00:00Z']) {
      expect((await grant(expiresAt)).status).toBe(400);
    }
  });

  it.each(['2031-02-29', '0000-00-00', '0999-12-31'])('refuses %s, a day no DATE column holds', async (day) => {
    const cookie = await authCookie();
    const body = await request(app).post('/api/v1/time-off').set('Cookie', cookie).send({ startDate: day, endDate: day });
    expect(body.status).toBe(400);
    const query = await request(app).get('/api/v1/shifts').query({ startDate: day }).set('Cookie', cookie);
    expect(query.status).toBe(400);
  });
});

describe('calendar feeds against the real schema (#1194, #1005)', () => {
  const today = new Date();
  /** The hour of a day after today, on the clock of the installation. */
  const at = (days: number, hour: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour);
  let schedule: number;
  let token: string;
  const feed = (name: string) =>
    request(app).get(`/api/v1/calendar/${name}.ics`).query(name === 'aggregate' ? { token, futureDays: 365 } : { token });

  beforeAll(async () => {
    const [firstDay, lastDay] = [at(200, 0), at(201, 0)];
    const [created] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('Feeds', ?, ?, ?, 'published', ?)`,
      [firstDay, lastDay, departmentId, userId]
    );
    schedule = created.insertId;
    await admin.query(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, ?, '09:00', '17:00', 1, 1, 'open'), (?, ?, ?, '22:00', '06:00', 1, 1, 'open')`,
      [schedule, departmentId, firstDay, schedule, departmentId, lastDay]
    );
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status) SELECT id, ?, 'confirmed' FROM shifts WHERE schedule_id = ?`,
      [userId, schedule]
    );
    const issued = await request(app).post('/api/v1/calendar/tokens').set('Cookie', await authCookie()).send({ label: 'Phone' });
    token = issued.body.data.token;
  });
  afterAll(() => admin.query('DELETE FROM schedules WHERE id = ?', [schedule]));

  it.each(['feed', 'aggregate'])('%s.ics gives the hours of a day and a night shift', async (name) => {
    const { status, text } = await feed(name);
    expect(status).toBe(200);
    expect(text).toContain(`DTSTART:${icsMoment(at(200, 9))}\r\nDTEND:${icsMoment(at(200, 17))}`);
    expect(text).toContain(`DTSTART:${icsMoment(at(201, 22))}\r\nDTEND:${icsMoment(at(202, 6))}`);
  });

  it('sends the feed again when a shift passes to another person', async () => {
    const { etag } = (await feed('aggregate')).headers;
    expect((await feed('aggregate').set('If-None-Match', etag)).status).toBe(304);
    await admin.query(
      'UPDATE shift_assignments SET user_id = ? WHERE shift_id IN (SELECT id FROM shifts WHERE schedule_id = ?)',
      [delegateeId, schedule]
    );
    expect((await feed('aggregate').set('If-None-Match', etag)).status).toBe(200);
  });
});

describe('SSO sign-in against the real schema (#815)', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  /** A local account and an identity provider that may not create accounts. */
  const fixture = async () => {
    const email = `sso-link-${tag()}@example.com`;
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Sso', 'Link', 1)`,
      [email]
    );
    const [idp] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO sso_providers (name, issuer, client_id, authorization_url, token_url, jwks_url, is_active)
       VALUES (?, 'https://idp.example.com', 'client', 'https://idp.example.com/a', 'https://idp.example.com/t', 'https://idp.example.com/j', 1)`,
      [`idp-${tag()}`]
    );
    const { database } = require('../../config/database');
    const { SsoAuthService } = require('../../services/SsoAuthService');
    const { SsoProviderService } = require('../../services/SsoProviderService');
    const provider = await new SsoProviderService(database.getPool()).getById(idp.insertId);
    const signIn = (claimed: string, emailVerified = true, jitProvisioningEnabled = false) =>
      new SsoAuthService(database.getPool()).findOrCreateUser(
        { ...provider, jitProvisioningEnabled },
        { sub: `sub-${tag()}`, email: claimed, emailVerified }
      );
    const links = async (): Promise<number> => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS links FROM sso_identities WHERE provider_id = ?`,
        [idp.insertId]
      );
      return Number(rows[0].links);
    };
    return { email, personId: person.insertId, signIn, links };
  };

  it('creates an account without a local password (#1103)', async () => {
    const { signIn } = await fixture();
    const created = await signIn(`sso-new-${tag()}@example.com`, true, true);
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT password_hash FROM users WHERE id = ?', [created.id]);
    expect(rows).toEqual([{ password_hash: null }]);
  });

  it('refuses an address the column would call equal but is not the same', async () => {
    const { email, signIn, links } = await fixture();

    for (const lookalike of [`ś${email.slice(1)}`, `${email} `]) {
      await expect(signIn(lookalike)).rejects.toMatchObject({ status: 403 });
    }
    expect(await links()).toBe(0);
  });

  it('refuses an unverified address', async () => {
    const { email, signIn, links } = await fixture();

    await expect(signIn(email, false)).rejects.toMatchObject({ status: 403 });
    expect(await links()).toBe(0);
  });

  it('refuses an account with a second factor', async () => {
    const { email, personId, signIn, links } = await fixture();
    await admin.query(`INSERT INTO two_factor_methods (user_id, method_type, enabled) VALUES (?, 'totp', 1)`, [personId]);

    await expect(signIn(email)).rejects.toMatchObject({ status: 403 });
    expect(await links()).toBe(0);
  });

  it('links the same address in another letter case', async () => {
    const { email, personId, signIn, links } = await fixture();

    expect((await signIn(email.toUpperCase())).id).toBe(personId);
    expect(await links()).toBe(1);
  });
});

describe('internal faults are not disclosed to the client (#895)', () => {
  it('renders a real MySQL driver error as the generic 500 with the request id', async () => {
    // Force a genuine driver failure on one statement rather than mounting a
    // throwing route (which production code must not carry): the skills list
    // query is swapped for one naming a column that does not exist, so MySQL
    // itself answers ER_BAD_FIELD_ERROR with schema detail in the message —
    // the class of text #895 saw on screen.
    // The marker is a column alias only SkillService.list selects, so the
    // statements `authenticate` issues (the user's own skills among them)
    // pass through untouched.
    const marker = 'AS shift_requirement_count';
    const cookie = await authCookie();
    const { database } = require('../../config/database');
    const pool = database.getPool();
    const original = pool.execute.bind(pool);
    const spy = jest.spyOn(pool, 'execute').mockImplementation(((...args: unknown[]) =>
      typeof args[0] === 'string' && args[0].includes(marker)
        ? original('SELECT s.no_such_column FROM skills s')
        : original(...args)) as never);
    try {
      const res = await request(app).get('/api/v1/skills').set('Cookie', cookie);

      expect(res.status).toBe(500);
      expectErrorEnvelope(res.body);
      expect(res.body.error).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred',
        requestId: res.headers['x-request-id'],
      });
      expect(JSON.stringify(res.body)).not.toMatch(/no_such_column|ER_|field list|skills/);
      expect(spy.mock.calls.some(([sql]) => String(sql).includes(marker))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('user-management authority (#809, #810)', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;
  const PASSWORD = 'itest-authority-1';

  const roleId = async (name: string): Promise<number> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM roles WHERE name = ?', [name]);
    return rows[0].id as number;
  };

  const makeUser = async (role: string): Promise<{ id: number; email: string }> => {
    const email = `authority-${role.toLowerCase()}-${tag()}@example.com`;
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, ?, 'Authority', ?, 1)`,
      [email, await bcrypt.hash(PASSWORD, 4), role]
    );
    await admin.query(
      'INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = ?',
      [res.insertId, role]
    );
    return { id: res.insertId, email };
  };

  const makeDepartment = async (unitId: number | null = null): Promise<number> => {
    const [res] = await admin.query<mysql.ResultSetHeader>(
      'INSERT INTO departments (name, is_active, org_unit_id) VALUES (?, 1, ?)',
      [`Authority department ${tag()}`, unitId]
    );
    return res.insertId;
  };

  const departmentsOf = async (id: number): Promise<number[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT department_id FROM user_departments WHERE user_id = ? ORDER BY department_id',
      [id]
    );
    return rows.map((r) => r.department_id as number);
  };

  const roleNamesOf = async (id: number): Promise<string[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.name`,
      [id]
    );
    return rows.map((r) => r.name as string);
  };

  const userByEmail = async (email: string): Promise<number | null> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM users WHERE email = ?', [email]);
    return rows.length ? (rows[0].id as number) : null;
  };

  it('refuses a manager granting themselves Administrator through /employees', async () => {
    const manager = await makeUser('Manager');
    const cookie = await loginCookie(manager.email, PASSWORD);
    const res = await request(app)
      .put(`/api/v1/employees/${manager.id}`)
      .set('Cookie', cookie)
      .send({ roleIds: [await roleId('Administrator')] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(await roleNamesOf(manager.id)).toEqual(['Manager']);
  });

  it('refuses granting a role to another account when it carries permissions the actor lacks', async () => {
    const manager = await makeUser('Manager');
    const employee = await makeUser('Employee');
    const cookie = await loginCookie(manager.email, PASSWORD);
    const res = await request(app)
      .put(`/api/v1/employees/${employee.id}`)
      .set('Cookie', cookie)
      .send({ roleIds: [await roleId('Administrator')] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(await roleNamesOf(employee.id)).toEqual(['Employee']);
  });

  it('refuses a manager creating an Administrator through /employees and /employees/batch', async () => {
    const manager = await makeUser('Manager');
    const cookie = await loginCookie(manager.email, PASSWORD);
    const adminRole = await roleId('Administrator');
    const single = `authority-new-${tag()}@example.com`;
    const created = await request(app)
      .post('/api/v1/employees')
      .set('Cookie', cookie)
      .send({ email: single, password: 'Password1!', firstName: 'New', lastName: 'Admin', roleIds: [adminRole] });
    expect(created.status).toBe(403);
    expect(await userByEmail(single)).toBeNull();

    const batched = `authority-batch-${tag()}@example.com`;
    const batch = await request(app)
      .post('/api/v1/employees/batch')
      .set('Cookie', cookie)
      .send({ employees: [{ email: batched, password: 'Password1!', firstName: 'B', lastName: 'A', roleIds: [adminRole] }] });
    expect(batch.body.data.failed).toBe(1);
    expect(await userByEmail(batched)).toBeNull();
  });

  it('refuses a manager importing an Administrator by role name (CSV and vCard)', async () => {
    const manager = await makeUser('Manager');
    const cookie = await loginCookie(manager.email, PASSWORD);
    const csvEmail = `authority-csv-${tag()}@example.com`;
    const csv = await request(app)
      .post('/api/v1/import/employees')
      .set('Cookie', cookie)
      .send({ csv: `email,firstName,lastName,role\n${csvEmail},C,S,Administrator`, orgUnitId, defaultPassword: 'Password1!' });
    expect(csv.status).toBe(403);
    expect(await userByEmail(csvEmail)).toBeNull();

    const vcfEmail = `authority-vcf-${tag()}@example.com`;
    const vcf = await request(app)
      .post('/api/v1/directory/import-vcard')
      .set('Cookie', cookie)
      .send({
        vcf: `BEGIN:VCARD\nVERSION:3.0\nFN:V C\nEMAIL:${vcfEmail}\nX-ROLE:Administrator\nEND:VCARD`,
        orgUnitId,
        defaultPassword: 'Password1!',
      });
    expect(vcf.status).toBe(403);
    expect(await userByEmail(vcfEmail)).toBeNull();
  });

  it('applies the field policies to every way of writing a person (#1291)', async () => {
    const adminCookie = await authCookie();
    const manager = await makeUser('Manager');
    const employee = await makeUser('Employee');
    const managerCookie = await loginCookie(manager.email, PASSWORD);
    const newPerson = () => ({ email: `policy-${tag()}@example.com`, password: 'Password1!', firstName: 'P', lastName: 'Q', orgUnitId });
    await admin.query('UPDATE users SET hourly_rate = 20 WHERE id = ?', [employee.id]);
    await admin.query(
      `INSERT INTO employee_field_policies (field_key, pattern, edit_permission)
       VALUES ('phone', '^[+]', NULL), ('hourlyRate', NULL, 'settings.manage'), ('custom:badge', '^B', NULL)`
    );
    try {
      const csvEmail = newPerson().email;
      const refusals = [
        await request(app).post('/api/v1/employees').set('Cookie', adminCookie).send({ ...newPerson(), phone: '02' }),
        await request(app).post('/api/v1/users').set('Cookie', adminCookie).send({ ...newPerson(), phone: '02' }),
        await request(app).put(`/api/v1/employees/${employee.id}`).set('Cookie', adminCookie).send({ phone: '02' }),
        await request(app).put(`/api/v1/users/${employee.id}`).set('Cookie', adminCookie).send({ phone: '02' }),
        await request(app).put(`/api/v1/users/${employee.id}`).set('Cookie', managerCookie).send({ position: 'Nurse', hourlyRate: 21 }),
        await request(app).put(`/api/v1/directory/users/${employee.id}/fields`).set('Cookie', adminCookie).send({ fields: [{ key: 'badge', value: 'A1', isPublic: true }] }),
        await request(app).post('/api/v1/import/employees').set('Cookie', adminCookie).send({
          csv: `email,firstName,lastName,role,phone\n${csvEmail},C,S,Employee,02`, orgUnitId, defaultPassword: 'Password1!',
        }),
      ];
      expect(refusals.map((r) => [r.status, r.body.error?.code])).toEqual(refusals.map(() => [400, 'FIELD_POLICY_VIOLATION']));
      expect(await userByEmail(csvEmail)).toBeNull();

      const vcfEmail = newPerson().email;
      const vcf = await request(app).post('/api/v1/directory/import-vcard').set('Cookie', adminCookie).send({
        vcf: `BEGIN:VCARD\nVERSION:4.0\nFN:V C\nEMAIL:${vcfEmail}\nTEL:02\nEND:VCARD`, orgUnitId, defaultPassword: 'Password1!',
      });
      expect(vcf.body.data).toMatchObject({ inserted: 0, skipped: [{ email: vcfEmail, reason: expect.stringContaining('phone') }] });

      const edit = await request(app)
        .put(`/api/v1/employees/${employee.id}`)
        .set('Cookie', managerCookie)
        .send({ position: 'Nurse', phone: '+39 02', hourlyRate: 20 });
      expect(edit.status).toBe(200);
      const [[stored]] = await admin.query<mysql.RowDataPacket[]>('SELECT position, phone, hourly_rate FROM users WHERE id = ?', [employee.id]);
      expect(stored).toEqual({ position: 'Nurse', phone: '+39 02', hourly_rate: '20.00' });
    } finally {
      await admin.query(`DELETE FROM employee_field_policies WHERE field_key IN ('phone', 'hourlyRate', 'custom:badge')`);
    }
  });

  it('refuses a manager changing an Administrator account', async () => {
    const manager = await makeUser('Manager');
    const target = await makeUser('Administrator');
    const cookie = await loginCookie(manager.email, PASSWORD);

    // Without email the answer would carry the link, and with it the account.
    expect((await request(app).post(`/api/v1/users/${target.id}/password-link`).set('Cookie', cookie)).status).toBe(403);
    for (const body of [{ email: `taken-${tag()}@example.com` }, { isActive: false }, { roleIds: [] }]) {
      const viaUsers = await request(app).put(`/api/v1/users/${target.id}`).set('Cookie', cookie).send(body);
      expect({ body, status: viaUsers.status }).toEqual({ body, status: 403 });
      const viaEmployees = await request(app).put(`/api/v1/employees/${target.id}`).set('Cookie', cookie).send(body);
      expect({ body, status: viaEmployees.status }).toEqual({ body, status: 403 });
    }
    expect((await request(app).delete(`/api/v1/users/${target.id}`).set('Cookie', cookie)).status).toBe(403);
    expect((await request(app).delete(`/api/v1/employees/${target.id}`).set('Cookie', cookie)).status).toBe(403);

    // Untouched: the original password still works and the roles are intact.
    await loginCookie(target.email, PASSWORD);
    expect(await roleNamesOf(target.id)).toEqual(['Administrator']);
  });

  it('refuses a manager rewriting an Administrator\'s directory fields', async () => {
    const manager = await makeUser('Manager');
    const target = await makeUser('Administrator');
    const cookie = await loginCookie(manager.email, PASSWORD);
    const put = await request(app)
      .put(`/api/v1/directory/users/${target.id}/fields`)
      .set('Cookie', cookie)
      .send({ fields: [{ key: 'badge', value: 'x', isPublic: false }] });
    expect(put.status).toBe(403);
    const del = await request(app).delete(`/api/v1/directory/users/${target.id}/fields/badge`).set('Cookie', cookie);
    expect(del.status).toBe(403);
  });

  it('refuses deactivating one\'s own account through either router', async () => {
    const manager = await makeUser('Manager');
    const cookie = await loginCookie(manager.email, PASSWORD);
    expect((await request(app).delete(`/api/v1/employees/${manager.id}`).set('Cookie', cookie)).status).toBe(400);
    expect((await request(app).put(`/api/v1/employees/${manager.id}`).set('Cookie', cookie).send({ isActive: false })).status).toBe(400);
    expect((await request(app).put(`/api/v1/users/${manager.id}`).set('Cookie', cookie).send({ isActive: false })).status).toBe(400);
    await loginCookie(manager.email, PASSWORD);
  });

  describe('a manager scoped to one org unit', () => {
    const makeUnit = async (): Promise<number> => {
      const [r] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO org_units (name, description, parent_id, manager_user_id, is_active) VALUES (?, 'authority', NULL, NULL, 1)`,
        [`Authority unit ${tag()}`]
      );
      return r.insertId;
    };
    const scopedManager = async (unitId: number): Promise<{ id: number; email: string }> => {
      const manager = await makeUser('Manager');
      await admin.query('UPDATE user_roles SET scope_org_unit_id = ? WHERE user_id = ?', [unitId, manager.id]);
      return manager;
    };
    const member = async (unitId: number): Promise<{ id: number; email: string }> => {
      const employee = await makeUser('Employee');
      await admin.query('INSERT INTO user_org_units (user_id, org_unit_id) VALUES (?, ?)', [employee.id, unitId]);
      return employee;
    };

    it('manages accounts in its unit but not accounts in another unit', async () => {
      const mine = await makeUnit();
      const other = await makeUnit();
      const manager = await scopedManager(mine);
      const cookie = await loginCookie(manager.email, PASSWORD);
      const inside = await member(mine);
      const outside = await member(other);

      const ok = await request(app).put(`/api/v1/employees/${inside.id}`).set('Cookie', cookie).send({ position: 'In scope' });
      expect(ok.status).toBe(200);
      const refused = await request(app).put(`/api/v1/employees/${outside.id}`).set('Cookie', cookie).send({ position: 'Out of scope' });
      // 404, as for an account that does not exist: an out-of-scope row is not
      // disclosed (AccessPolicy, #813).
      expect(refused.status).toBe(404);
      expect(refused.body.error.code).toBe('NOT_FOUND');
      expect((await request(app).post(`/api/v1/users/${outside.id}/password-link`).set('Cookie', cookie)).status).toBe(404);
      expect((await request(app).post(`/api/v1/users/${inside.id}/password-link`).set('Cookie', cookie)).status).toBe(200);
      await loginCookie(outside.email, PASSWORD);
    });

    it("moves a person between its own departments only, leaving other units' memberships alone", async () => {
      const mine = await makeUnit();
      const other = await makeUnit();
      const cookie = await loginCookie((await scopedManager(mine)).email, PASSWORD);
      const shared = await member(mine);
      const [from, to] = [await makeDepartment(mine), await makeDepartment(mine)];
      const [foreign, foreignToo] = [await makeDepartment(other), await makeDepartment(other)];
      await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?), (?, ?)', [shared.id, from, shared.id, foreign]);

      for (const router of ['employees', 'users']) {
        const put = (departmentIds: number[]) =>
          request(app).put(`/api/v1/${router}/${shared.id}`).set('Cookie', cookie).send({ departmentIds });
        // Joining and leaving another unit's department are both refused.
        expect((await put([from, foreign, foreignToo])).status).toBe(404);
        expect((await put([from])).status).toBe(404);
        expect(await departmentsOf(shared.id)).toEqual([from, foreign]);

        expect((await put([to, foreign])).status).toBe(200);
        expect(await departmentsOf(shared.id)).toEqual([to, foreign]);
        expect((await put([from, foreign])).status).toBe(200);
      }
    });

    it.each([
      ['scoped to one unit', true],
      ['of the whole organization', false],
    ])('a manager %s adds a person who signs in and sees the published schedule (#1180)', async (_label, scoped) => {
      const unit = await makeUnit();
      const manager = scoped ? await scopedManager(unit) : await makeUser('Manager');
      const departmentId = await makeDepartment(unit);
      const [schedule] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
         VALUES (?, '2031-03-01', '2031-03-31', ?, 'published', ?)`,
        [`Published ${tag()}`, departmentId, manager.id]
      );
      const email = `authority-default-${tag()}@example.com`;
      const created = await request(app)
        .post('/api/v1/employees')
        .set('Cookie', await loginCookie(manager.email, PASSWORD))
        .send({ email, password: PASSWORD, firstName: 'New', lastName: 'Person', departmentIds: [departmentId] });
      expect(created.status).toBe(201);
      expect(await roleNamesOf(created.body.data.id)).toEqual(['Employee']);

      const own = await loginCookie(email, PASSWORD);
      for (const path of [`/schedules/${schedule.insertId}`, '/org/units', '/policies']) {
        const { status } = await request(app).get(`/api/v1${path}`).set('Cookie', own);
        expect({ path, status }).toEqual({ path, status: 200 });
      }
    });

    it('cannot mint an organization-wide account by granting an unscoped role', async () => {
      const unit = await makeUnit();
      const manager = await scopedManager(unit);
      const cookie = await loginCookie(manager.email, PASSWORD);
      const email = `authority-wide-${tag()}@example.com`;
      const res = await request(app)
        .post('/api/v1/employees')
        .set('Cookie', cookie)
        .send({ email, password: 'Password1!', firstName: 'Wide', lastName: 'Manager', roleIds: [await roleId('Manager')] });
      expect(res.status).toBe(403);
      expect(await userByEmail(email)).toBeNull();

      const csvEmail = `authority-wide-csv-${tag()}@example.com`;
      const csv = await request(app)
        .post('/api/v1/import/employees')
        .set('Cookie', cookie)
        .send({ csv: `email,firstName,lastName,role\n${csvEmail},W,C,Manager`, orgUnitId: unit, defaultPassword: 'Password1!' });
      expect(csv.status).toBe(403);
      expect(await userByEmail(csvEmail)).toBeNull();
    });

    it('imports people without naming a role, and they get the default one', async () => {
      const unit = await makeUnit();
      const cookie = await loginCookie((await scopedManager(unit)).email, PASSWORD);
      const [first, second] = [`authority-csv-${tag()}@example.com`, `authority-csv-${tag()}@example.com`];
      const csv = await request(app)
        .post('/api/v1/import/employees')
        .set('Cookie', cookie)
        .send({
          csv: `email;firstName;lastName;role;hourlyRate\n${first};O;K;;21,50\n${second};O;K;;`,
          orgUnitId: unit,
          defaultPassword: 'Password1!',
        });
      expect(csv.status).toBe(200);
      expect(await roleNamesOf((await userByEmail(first))!)).toEqual(['Employee']);
      expect(await roleNamesOf((await userByEmail(second))!)).toEqual(['Employee']);
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        'SELECT u.hourly_rate, m.org_unit_id FROM users u JOIN user_org_units m ON m.user_id = u.id WHERE u.email = ?',
        [first]
      );
      expect(rows).toEqual([{ hourly_rate: expect.anything(), org_unit_id: unit }]);
      expect(Number(rows[0].hourly_rate)).toBe(21.5);
    });
  });

  describe('the default role (#1180)', () => {
    const editRole = async (id: number, body: object) =>
      request(app).put(`/api/v1/roles/${id}`).set('Cookie', await authCookie()).send(body);
    const defaults = async (): Promise<string[]> => {
      const res = await request(app).get('/api/v1/roles').set('Cookie', await authCookie());
      return res.body.data.filter((r: { isDefault: boolean }) => r.isDefault).map((r: { name: string }) => r.name);
    };
    const createEmployee = async (cookie: string) =>
      request(app).post('/api/v1/employees').set('Cookie', cookie)
        .send({ email: `default-${tag()}@example.com`, password: PASSWORD, firstName: 'New', lastName: 'Person', orgUnitId });
    const importCard = async (cookie: string, roleLine = '') => {
      const email = `default-vcf-${tag()}@example.com`;
      const res = await request(app).post('/api/v1/directory/import-vcard').set('Cookie', cookie).send({
        vcf: `BEGIN:VCARD\nVERSION:3.0\nFN:New Person\nEMAIL:${email}\n${roleLine}END:VCARD`,
        orgUnitId,
        defaultPassword: PASSWORD,
      });
      return { email, res };
    };

    afterEach(async () => {
      await editRole(await roleId('Employee'), { isDefault: true });
    });

    it('is chosen by an administrator, given to new accounts, and not deletable meanwhile', async () => {
      expect(await defaults()).toEqual(['Employee']);
      const name = `Starter ${tag()}`;
      const role = (await request(app).post('/api/v1/roles').set('Cookie', await authCookie()).send({ name })).body.data;
      const remove = async () => request(app).delete(`/api/v1/roles/${role.id}`).set('Cookie', await authCookie());

      expect((await editRole(role.id, { isDefault: true })).status).toBe(200);
      expect(await defaults()).toEqual([name]);
      const created = await createEmployee(await authCookie());
      expect(await roleNamesOf(created.body.data.id)).toEqual([name]);
      expect((await remove()).status).toBe(409);

      expect((await editRole(2147483647, { isDefault: true })).status).toBe(404);
      expect((await editRole(role.id, { isDefault: false })).status).toBe(400);
      expect(await defaults()).toEqual([name]);

      await editRole(await roleId('Employee'), { isDefault: true });
      expect((await remove()).status).toBe(200);
    });

    it('stays organization-wide beside a role for one unit, until it is revoked', async () => {
      const cookie = await authCookie();
      const other = await makeDepartment(orgUnitId);
      const colleague = (await createEmployee(cookie)).body.data.id;
      const [schedule] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
         VALUES (?, '2031-04-01', '2031-04-30', ?, 'published', ?)`,
        [`Other unit ${tag()}`, other, colleague]
      );
      const [unit] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO org_units (name, is_active) VALUES (?, 1)`,
        [`Own unit ${tag()}`]
      );
      const email = `default-manager-${tag()}@example.com`;
      const created = await request(app).post('/api/v1/users').set('Cookie', cookie)
        .send({ email, password: PASSWORD, firstName: 'New', lastName: 'Manager', orgUnitId: unit.insertId });
      const grants = `/api/v1/roles/users/${created.body.data.id}`;
      const granted = await request(app).post(grants).set('Cookie', cookie)
        .send({ roleId: await roleId('Manager'), scopeOrgUnitId: unit.insertId });
      expect(granted.status).toBe(201);

      const own = await loginCookie(email, PASSWORD);
      const otherUnit = async () =>
        Promise.all(
          [`employees/${colleague}`, `schedules/${schedule.insertId}`].map(
            async (path) => (await request(app).get(`/api/v1/${path}`).set('Cookie', own)).status
          )
        );
      expect(await otherUnit()).toEqual([200, 200]);

      const revoked = await request(app).delete(`${grants}/${await roleId('Employee')}`).set('Cookie', cookie).send({});
      expect(revoked.status).toBe(200);
      expect(await otherUnit()).toEqual([404, 404]);
    });

    it('does not let a manager create an account with more permissions than their own', async () => {
      await editRole(await roleId('Administrator'), { isDefault: true });
      const manager = await makeUser('Manager');
      const cookie = await loginCookie(manager.email, PASSWORD);
      expect((await createEmployee(cookie)).status).toBe(403);
      const { email, res } = await importCard(cookie);
      expect(res.status).toBe(403);
      expect(await userByEmail(email)).toBeNull();
      const csvEmail = `default-csv-${tag()}@example.com`;
      const csv = await request(app).post('/api/v1/import/employees').set('Cookie', cookie)
        .send({ csv: `email,firstName,lastName\n${csvEmail},New,Person`, orgUnitId, defaultPassword: PASSWORD });
      expect(csv.status).toBe(403);
      expect(await userByEmail(csvEmail)).toBeNull();
    });

    it.each([
      ['no role', '', ['Employee']],
      ['only unknown roles', 'X-ROLE:Ghost,Phantom\n', ['Employee']],
      ['one known role among others', 'X-ROLE:Ghost,Manager\n', ['Manager']],
    ])('is given to the person of a vCard unless the card names a known role: %s', async (_label, line, roles) => {
      const { email, res } = await importCard(await authCookie(), line);
      expect(res.status).toBe(200);
      expect(await roleNamesOf((await userByEmail(email))!)).toEqual(roles);
    });

    it('is one at most, whatever writes the table', async () => {
      await expect(admin.query(`UPDATE roles SET is_default = TRUE WHERE name = 'Manager'`)).rejects.toThrow(/Duplicate/);
      await expect(admin.query(`UPDATE roles SET is_default = FALSE WHERE name = 'Manager'`)).rejects.toThrow(/default_role_is_true_or_null/);
    });
  });

  it('saves what the employee form sends: a new department and cleared optional fields', async () => {
    const manager = await makeUser('Manager');
    const employee = await makeUser('Employee');
    const cookie = await loginCookie(manager.email, PASSWORD);
    const [from, to] = [await makeDepartment(), await makeDepartment()];
    await admin.query("UPDATE users SET phone = '555', position = 'Nurse', hourly_rate = 20 WHERE id = ?", [employee.id]);
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [employee.id, from]);
    const put = (body: object) => request(app).put(`/api/v1/employees/${employee.id}`).set('Cookie', cookie).send(body);

    const saved = await put({
      employeeId: `E${tag()}`,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: employee.email,
      phone: null,
      position: null,
      hourlyRate: null,
      departmentIds: [to],
    });
    expect(saved.status).toBe(200);
    expect(await departmentsOf(employee.id)).toEqual([to]);
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT phone, position, hourly_rate FROM users WHERE id = ?', [employee.id]);
    expect(rows).toEqual([{ phone: null, position: null, hourly_rate: null }]);

    const listed = await request(app).get('/api/v1/employees').query({ search: employee.email }).set('Cookie', cookie);
    expect(listed.body.data[0].departmentIds).toEqual([to]);

    expect((await put({ departmentIds: [2147483647] })).status).toBe(404);
    expect(await departmentsOf(employee.id)).toEqual([to]);
  });

  it('still lets a manager manage employees and grant roles within their own permissions', async () => {
    const manager = await makeUser('Manager');
    const employee = await makeUser('Employee');
    const cookie = await loginCookie(manager.email, PASSWORD);

    const edited = await request(app)
      .put(`/api/v1/employees/${employee.id}`)
      .set('Cookie', cookie)
      .send({ position: 'Charge nurse', roleIds: [await roleId('Employee')] });
    expect(edited.status).toBe(200);

    const csvEmail = `authority-ok-${tag()}@example.com`;
    const csv = await request(app)
      .post('/api/v1/import/employees')
      .set('Cookie', cookie)
      .send({ csv: `email,firstName,lastName,role\n${csvEmail},O,K,Employee`, orgUnitId, defaultPassword: 'Password1!' });
    expect(csv.status).toBe(200);
    expect(await roleNamesOf((await userByEmail(csvEmail))!)).toEqual(['Employee']);
  });

  describe('the org unit of a new account (#948)', () => {
    const makeUnit = async (): Promise<number> => {
      const [res] = await admin.query<mysql.ResultSetHeader>('INSERT INTO org_units (name, is_active) VALUES (?, 1)', [`Home unit ${tag()}`]);
      return res.insertId;
    };
    const unitsOf = async (email: string): Promise<Array<{ unit: number; isPrimary: number }>> => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT m.org_unit_id AS unit, m.is_primary AS isPrimary FROM user_org_units m JOIN users u ON u.id = m.user_id
          WHERE u.email = ? ORDER BY m.is_primary DESC, m.org_unit_id`,
        [email]
      );
      return rows.map(({ unit, isPrimary }) => ({ unit, isPrimary }));
    };
    const newEmail = () => `home-unit-${tag()}@example.com`;
    const send = async (path: string, body: Record<string, unknown>) =>
      request(app).post(`/api/v1${path}`).set('Cookie', await authCookie()).send(body);

    it.each(['/users', '/employees'])('POST %s takes it from the first department, or as chosen', async (path) => {
      const [first, second] = [await makeUnit(), await makeUnit()];
      // Created in the opposite order, so that the answer cannot come from the ids.
      const inSecond = await makeDepartment(second);
      const inFirst = await makeDepartment(first);
      const person = () => ({ email: newEmail(), password: 'Password1!', firstName: 'Home', lastName: 'Unit' });

      const byDepartment = { ...person(), departmentIds: [inFirst, inSecond] };
      expect((await send(path, byDepartment)).status).toBe(201);
      expect(await unitsOf(byDepartment.email)).toEqual([{ unit: first, isPrimary: 1 }, { unit: second, isPrimary: 0 }]);

      const chosen = { ...person(), departmentIds: [await makeDepartment()], orgUnitId: second };
      expect((await send(path, chosen)).status).toBe(201);
      expect(await unitsOf(chosen.email)).toEqual([{ unit: second, isPrimary: 1 }]);

      const nowhere = { ...person(), departmentIds: [await makeDepartment()] };
      const refused = await send(path, nowhere);
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toMatch(/org unit/);
      expect(await userByEmail(nowhere.email)).toBeNull();
    });

    it.each([
      ['/import/employees', (email: string) => ({ csv: `email,firstName,lastName,role\n${email},Home,Unit,Employee` })],
      ['/directory/import-vcard', (email: string) => ({ vcf: `BEGIN:VCARD\nVERSION:3.0\nFN:Home Unit\nEMAIL:${email}\nEND:VCARD` })],
    ])('POST %s puts everyone in the chosen unit, and needs one', async (path, file) => {
      const unit = await makeUnit();
      const email = newEmail();
      expect((await send(path, { ...file(email), defaultPassword: 'Password1!' })).status).toBe(400);
      expect((await send(path, { ...file(email), orgUnitId: unit, defaultPassword: 'Password1!' })).status).toBe(200);
      expect(await unitsOf(email)).toEqual([{ unit, isPrimary: 1 }]);
    });
  });

  describe('a file is held to the limits of the API (#1187)', () => {
    const send = async (path: string, body: Record<string, unknown>) =>
      request(app).post(`/api/v1${path}`).set('Cookie', await authCookie()).send(body);
    const credentials = () => ({ orgUnitId, defaultPassword: 'Password1!' });
    const EMPLOYEES = 'email,firstName,lastName,role,employeeId,hourlyRate';
    const SHIFTS = 'scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff';

    it.each([
      ['a cell that is too long', 'L'.repeat(101), '', 'firstName'],
      ['a number out of range', 'L', '100000000', 'hourlyRate'],
    ])('reports %s in an employee row and creates nobody', async (_label, firstName, hourlyRate, field) => {
      const good = `limits-${tag()}@example.com`;
      const res = await send('/import/employees', {
        csv: `${EMPLOYEES}\n${good},O,K,Employee,,\nlimits-bad-${tag()}@example.com,${firstName},K,Employee,,${hourlyRate}`,
        ...credentials(),
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'IMPORT_INVALID',
        details: [{ row: 3, message: expect.stringMatching(new RegExp(`^${field}: `)) }],
      });
      expect(await userByEmail(good)).toBeNull();
    });

    it('reports an employee ID already in use by its row', async () => {
      const employeeId = tag().slice(-20);
      const [first, second] = [`limits-${tag()}@example.com`, `limits-${tag()}@example.com`];
      const res = await send('/import/employees', {
        csv: `${EMPLOYEES}\n${first},O,K,Employee,${employeeId},\n${second},O,K,Employee,${employeeId},`,
        ...credentials(),
      });
      expect(res.body.error.details).toEqual([{ row: 3, message: `Email or employee ID already exists: ${second}` }]);
      expect(await userByEmail(first)).toBeNull();
    });

    it.each([
      ['a cell that is too long', () => `${scheduleId},${departmentId},${inDays(24)},${'0'.repeat(300)}9:00,17:00,1,2`, /^startTime: /],
      ['a number out of range', () => `${scheduleId},${departmentId},${inDays(24)},09:00,17:00,1,2147483648`, /^maxStaff: /],
      ['a schedule that does not exist', () => `2147483647,${departmentId},${inDays(24)},09:00,17:00,1,2`, /^Schedule not found$/],
    ])('reports %s in a shift row and creates nothing', async (_label, line, message) => {
      const good = `${scheduleId},${departmentId},${inDays(24)},03:07,17:00,1,2`;
      const res = await send('/import/shifts', { csv: `${SHIFTS}\n${good}\n${line()}` });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([{ row: 3, message: expect.stringMatching(message) }]);
      const [rows] = await admin.query<mysql.RowDataPacket[]>("SELECT id FROM shifts WHERE start_time = '03:07:00'");
      expect(rows).toEqual([]);
    });

    it('refuses a shift in an inactive department by its row', async () => {
      const inactive = await makeDepartment();
      const [schedule] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
         VALUES ('Limits', CURDATE(), CURDATE() + INTERVAL 27 DAY, ?, 'draft', ?)`,
        [inactive, userId]
      );
      await admin.query('UPDATE departments SET is_active = 0 WHERE id = ?', [inactive]);
      const res = await send('/import/shifts', { csv: `${SHIFTS}\n${schedule.insertId},${inactive},${inDays(24)},09:00,17:00,1,2` });
      expect(res.body.error.details).toEqual([{ row: 2, message: 'Department not found' }]);
    });

    it('skips a vCard the database would refuse, without its text', async () => {
      const employeeId = tag().slice(-20);
      const card = (name: string, email: string) => `BEGIN:VCARD\nFN:${name}\nEMAIL:${email}\nX-EMPLOYEE-ID:${employeeId}\nEND:VCARD`;
      const [long, first, second] = ['a', 'b', 'c'].map((name) => `limits-${name}-${tag()}@example.com`);
      const res = await send('/directory/import-vcard', {
        vcf: [card(`${'L'.repeat(101)} K`, long), card('O K', first), card('O K', second)].join('\n'),
        ...credentials(),
      });
      expect(res.body.data).toMatchObject({
        inserted: 1,
        skipped: [
          { email: long, reason: expect.stringMatching(/^firstName: /) },
          { email: second, reason: 'A record with the same values already exists' },
        ],
      });
    });
  });
});

/**
 * Regression for #824: every paginated listing bound `LIMIT ? OFFSET ?` through
 * `execute()`, which MySQL's binary protocol rejects with ER_WRONG_ARGUMENTS —
 * so each of these routes answered 200 unpaginated and 500 the moment a client
 * asked for a page. The mocked unit suites asserted the bound parameters and so
 * certified the bug; only a real server can tell.
 */
describe('paginated listings run against the real schema (#824)', () => {
  const PAGE_SIZE = 2;
  // Odd and larger than PAGE_SIZE, so every page boundary of a walk over the
  // tie group falls INSIDE it at least once.
  const ROWS = 5;
  const TIE_TAG = 'itest.paging.tie';
  // Every seeded row of a resource is identical on that listing's primary
  // sort, so their relative order is decided by the `id` tiebreaker alone:
  // drop it and MySQL is free to repeat a row on two pages and skip another.
  // Measured on 8.0: removing it makes the schedules and shifts cases
  // fail; for users, assignments and the audit log the server's plan
  // happens to yield id order anyway, so there the tests pin the contract
  // rather than catch a removal.
  const seeded: Record<string, { ids: number[]; idOrder: 'asc' | 'desc' }> = {};

  beforeAll(async () => {
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, description, is_active) VALUES ('Itest Paging Dept', 'pagination', 1)`
    );
    // One shift slot, far from every other fixture's dates.
    const slot = { offsetDays: 400, start: '08:00:00', end: '12:00:00' };
    const users: number[] = [];
    const schedules: number[] = [];
    const shifts: number[] = [];
    const assignments: number[] = [];
    const audit: number[] = [];
    for (let i = 0; i < ROWS; i++) {
      const [user] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
         VALUES (?, 'x', 'Paging', 'Twin', 1)`,
        [`itest-paging-${i}@example.com`]
      );
      users.push(user.insertId);
      const [sched] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
         VALUES (?, CURDATE() + INTERVAL ? DAY, CURDATE() + INTERVAL ? DAY, ?, 'draft', ?)`,
        [`Itest Paging ${i}`, slot.offsetDays, slot.offsetDays + 6, dept.insertId, userId]
      );
      schedules.push(sched.insertId);
      const [shift] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, CURDATE() + INTERVAL ? DAY, ?, ?, 1, 2, 'open')`,
        [sched.insertId, dept.insertId, slot.offsetDays, slot.start, slot.end]
      );
      shifts.push(shift.insertId);
      const [assignment] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
        [shift.insertId, user.insertId]
      );
      assignments.push(assignment.insertId);
      // Same second, as a burst of writes from one request produces.
      const [log] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO audit_logs (user_id, action, entity_type, created_at)
         VALUES (?, ?, 'paging', '2030-01-01 00:00:00')`,
        [userId, TIE_TAG]
      );
      audit.push(log.insertId);
    }
    seeded.employees = { ids: users, idOrder: 'asc' };
    seeded.users = { ids: users, idOrder: 'asc' };
    seeded.assignments = { ids: assignments, idOrder: 'asc' };
    seeded.schedules = { ids: schedules, idOrder: 'desc' };
    seeded.shifts = { ids: shifts, idOrder: 'asc' };
    seeded.audit = { ids: audit, idOrder: 'desc' };
  });

  const sortedIds = (ids: number[], order: 'asc' | 'desc'): number[] =>
    [...ids].sort((a, b) => (order === 'asc' ? a - b : b - a));

  it.each(['employees', 'users', 'assignments', 'schedules', 'shifts'])(
    'GET /api/v1/%s pages through tied rows by id, without repeats or gaps',
    async (resource) => {
      const cookie = await authCookie();
      const all = await request(app).get(`/api/v1/${resource}`).set('Cookie', cookie);
      expect(all.status).toBe(200);
      const total = all.body.data.length;

      const walked: number[] = [];
      for (let n = 1; n <= Math.ceil(total / PAGE_SIZE); n++) {
        const res = await request(app)
          .get(`/api/v1/${resource}?page=${n}&pageSize=${PAGE_SIZE}`)
          .set('Cookie', cookie);
        expect(res.status).toBe(200);
        walked.push(...res.body.data.map((row: { id: number }) => row.id));
      }

      // Every row exactly once, in the listing's order.
      expect(walked).toEqual(all.body.data.map((row: { id: number }) => row.id));
      const { ids, idOrder } = seeded[resource];
      expect(walked.filter((id) => ids.includes(id))).toEqual(sortedIds(ids, idOrder));
    }
  );

  it('GET /api/v1/users lists a person in two departments of the same manager once (#1007)', async () => {
    const email = 'itest-two-departments@example.com';
    const [manager] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Two', 'Departments', 1)`,
      [email, await bcrypt.hash(DELEGATEE_PASSWORD, 4)]
    );
    await admin.query(`INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Manager'`, [manager.insertId]);
    const person = seeded.users.ids[0];
    for (const name of ['Itest Managed A', 'Itest Managed B']) {
      const [dept] = await admin.query<mysql.ResultSetHeader>(
        'INSERT INTO departments (name, manager_id, is_active) VALUES (?, ?, 1)',
        [name, manager.insertId]
      );
      await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [person, dept.insertId]);
    }

    const cookie = await loginCookie(email, DELEGATEE_PASSWORD);
    const res = await request(app).get('/api/v1/users?page=1&pageSize=10').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.data.map((row: { id: number }) => row.id)).toEqual([person]);
    expect(res.body.meta.total).toBe(1);
  });

  it('GET /api/v1/audit-logs pages through same-second entries newest id first', async () => {
    const cookie = await authCookie();
    const walked: number[] = [];
    for (let n = 1; n <= Math.ceil(ROWS / PAGE_SIZE); n++) {
      const res = await request(app)
        .get(`/api/v1/audit-logs?action=${TIE_TAG}&page=${n}&pageSize=${PAGE_SIZE}`)
        .set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body.meta.total).toBe(ROWS);
      walked.push(...res.body.data.map((row: { id: number }) => row.id));
    }
    expect(walked).toEqual(sortedIds(seeded.audit.ids, 'desc'));
  });

  it.each(['employees', 'users', 'assignments', 'schedules', 'shifts'])(
    'GET /api/v1/%s serves page 1 and page 2',
    async (resource) => {
      const cookie = await authCookie();
      const all = await request(app).get(`/api/v1/${resource}`).set('Cookie', cookie);
      expect(all.status).toBe(200);
      const total = all.body.data.length;
      expect(total).toBeGreaterThanOrEqual(2 * PAGE_SIZE);

      const page = (n: number) =>
        request(app).get(`/api/v1/${resource}?page=${n}&pageSize=${PAGE_SIZE}`).set('Cookie', cookie);
      const first = await page(1);
      const second = await page(2);

      for (const [res, n] of [[first, 1], [second, 2]] as const) {
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data).toHaveLength(PAGE_SIZE);
        // The count query and the page query apply the same filters, so the
        // total must agree with the unpaginated listing.
        expect(res.body.meta).toEqual({
          total,
          page: n,
          pageSize: PAGE_SIZE,
          pages: Math.ceil(total / PAGE_SIZE),
        });
      }

      const ids = (res: request.Response): number[] => res.body.data.map((row: { id: number }) => row.id);
      // OFFSET is really applied, and the order is total: the two pages are
      // consecutive slices of the full listing, with no row on both.
      expect(ids(second).some((id) => ids(first).includes(id))).toBe(false);
      expect([...ids(first), ...ids(second)]).toEqual(ids(all).slice(0, 2 * PAGE_SIZE));
    }
  );
});

// Session lifecycle against the real refresh_tokens table, with REAL cookie
// handling: a supertest agent keeps a cookie jar that honours each cookie's
// Path, exactly as a browser does. The earlier logout test set the Cookie
// header by hand, sending the refresh cookie to an endpoint a browser never
// sends it to — which is how a logout that revoked nothing passed (#816).
describe('session lifecycle (#816, #818, #820)', () => {
  const LOGOUT = '/api/v1/auth/refresh/logout';
  const REFRESH = '/api/v1/auth/refresh';
  const PASSWORD = 'itest-session-1';
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  type Jar = { setCookie(cookie: string, domain: string, path: string): void };
  const jarOf = (agent: ReturnType<typeof request.agent>): Jar => (agent as unknown as { jar: Jar }).jar;

  const makeUser = async (): Promise<{ id: number; email: string }> => {
    const email = `session-${tag()}@example.com`;
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, ?, 'Session', 'User', 1)`,
      [email, await bcrypt.hash(PASSWORD, 4)]
    );
    await admin.query(
      `INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Employee'`,
      [res.insertId]
    );
    return { id: res.insertId, email };
  };

  /** The raw value of a cookie a response set, if it set one. */
  const setCookieValue = (res: request.Response, name: string): string | undefined => {
    const raw = res.headers['set-cookie'];
    const all = Array.isArray(raw) ? raw : raw ? [raw] : [];
    return all
      .map((c: string) => c.split(';')[0])
      .find((c) => c.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  };

  /** Logs in through a cookie-jar agent; returns the agent and the refresh token it was given. */
  const browserLogin = async (email: string) => {
    const agent = request.agent(app);
    const login = await agent.post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);
    const refreshToken = setCookieValue(login, 'refresh_token');
    expect(refreshToken).toBeDefined();
    return { agent, refreshToken: refreshToken! };
  };

  // Presenting a captured token on /refresh by header is faithful: /refresh is
  // the one path a browser does send the refresh cookie to. It models the
  // token surviving somewhere the logout did not reach (another tab's jar, a
  // copy an attacker took) — the case revocation exists for.
  const refreshWith = (token: string) => request(app).post(REFRESH).set('Cookie', `refresh_token=${token}`);

  const liveTokens = async (userId: number): Promise<number> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL',
      [userId]
    );
    return Number(rows[0].n);
  };

  describe('logout revokes the refresh token', () => {
    it('with a valid access token', async () => {
      const user = await makeUser();
      const { agent, refreshToken } = await browserLogin(user.email);

      const out = await agent.post(LOGOUT);
      expect(out.status).toBe(200);

      expect((await agent.get('/api/v1/auth/verify')).status).toBe(401);
      expect((await agent.post(REFRESH)).status).toBe(401);
      expect((await refreshWith(refreshToken)).status).toBe(401);
      expect(await liveTokens(user.id)).toBe(0);
    });

    it('with an expired access token', async () => {
      const user = await makeUser();
      const { agent, refreshToken } = await browserLogin(user.email);
      // The jar now holds an access token past its expiry — what a browser
      // presents after the 15-minute window — next to the real refresh cookie.
      const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
      const { config } = require('../../config') as typeof import('../../config');
      const expired = jwt.sign(
        { userId: user.id, jti: `expired-${tag()}`, exp: Math.floor(Date.now() / 1000) - 60 },
        config.jwt.secret
      );
      jarOf(agent).setCookie(`token=${expired}; Path=/`, '127.0.0.1', '/');

      const out = await agent.post(LOGOUT);
      expect(out.status).toBe(200);

      expect((await refreshWith(refreshToken)).status).toBe(401);
      expect(await liveTokens(user.id)).toBe(0);
    });

    it('for a native client presenting its tokens by value', async () => {
      const user = await makeUser();
      const login = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: user.email, password: PASSWORD });
      expect(login.status).toBe(200);
      const { accessToken, refreshToken } = login.body.data as { accessToken: string; refreshToken: string };

      // No cookies at all: a native WebView cannot rely on its jar.
      const out = await request(app)
        .post(LOGOUT)
        .set('X-Client-Type', 'mobile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ refreshToken });
      expect(out.status).toBe(200);

      const verify = await request(app).get('/api/v1/auth/verify').set('Authorization', `Bearer ${accessToken}`);
      expect(verify.status).toBe(401);
      const refresh = await request(app).post(REFRESH).set('X-Client-Type', 'mobile').send({ refreshToken });
      expect(refresh.status).toBe(401);
      expect(await liveTokens(user.id)).toBe(0);
    });
  });

  describe('changing one\'s own password (#1211)', () => {
    const NEW_PASSWORD = 'a-brand-new-password';
    const auditOf = async (userId: number): Promise<unknown[]> => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        'SELECT user_id, action FROM audit_logs WHERE entity_type = ? AND entity_id = ?',
        ['user', userId]
      );
      return rows;
    };

    it('ends every other session, keeps this one and is audited', async () => {
      const user = await makeUser();
      const mine = await browserLogin(user.email);
      const other = await browserLogin(user.email);
      // Puts the account in the auth cache, which must not keep the other session alive.
      expect((await other.agent.get('/api/v1/auth/verify')).status).toBe(200);

      const changed = await mine.agent.post('/api/v1/auth/password').send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

      expect(changed.status).toBe(200);
      expect(changed.body.data).toBeNull();
      expect((await mine.agent.get('/api/v1/auth/verify')).status).toBe(200);
      expect((await mine.agent.post(REFRESH)).status).toBe(200);
      expect((await other.agent.get('/api/v1/auth/verify')).body.error.code).toBe('TOKEN_REVOKED');
      expect((await other.agent.post(REFRESH)).status).toBe(401);
      expect((await refreshWith(mine.refreshToken)).status).toBe(401);
      expect((await request(app).post('/api/v1/auth/login').send({ email: user.email, password: PASSWORD })).status).toBe(401);
      await loginCookie(user.email, NEW_PASSWORD);
      expect(await auditOf(user.id)).toEqual([{ user_id: user.id, action: 'auth.password_changed' }]);
    });

    it('hands a native client the tokens it goes on with', async () => {
      const user = await makeUser();
      const mobile = (path: string) => request(app).post(`/api/v1/auth/${path}`).set('X-Client-Type', 'mobile');
      const { accessToken } = (await mobile('login').send({ email: user.email, password: PASSWORD })).body.data;

      const changed = await mobile('password').set('Authorization', `Bearer ${accessToken}`)
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

      expect(changed.status).toBe(200);
      const verify = (token: string) => request(app).get('/api/v1/auth/verify').set('Authorization', `Bearer ${token}`);
      expect((await verify(changed.body.data.accessToken)).status).toBe(200);
      expect((await verify(accessToken)).status).toBe(401);
      expect((await mobile('refresh').send({ refreshToken: changed.body.data.refreshToken })).status).toBe(200);
    });

    it('refuses a wrong current password and changes nothing', async () => {
      const user = await makeUser();
      const { agent } = await browserLogin(user.email);
      const refused = await agent.post('/api/v1/auth/password').send({ currentPassword: 'not-this-one', newPassword: NEW_PASSWORD });
      expect(refused.status).toBe(400);
      expectErrorEnvelope(refused.body);
      expect((await agent.get('/api/v1/auth/verify')).status).toBe(200);
      await loginCookie(user.email, PASSWORD);
      expect(await auditOf(user.id)).toEqual([]);
    });

    it.each(['users', 'employees'])('cannot be done by an administrator through PUT /%s', async (surface) => {
      const user = await makeUser();
      const refused = await request(app).put(`/api/v1/${surface}/${user.id}`).set('Cookie', await authCookie()).send({ password: NEW_PASSWORD });
      expect(refused.status).toBe(400);
      await loginCookie(user.email, PASSWORD);
    });
  });

  describe('deactivating ends every session', () => {
    it('deactivating the account, so reactivating it does not resurrect the old session', async () => {
      const user = await makeUser();
      const { agent, refreshToken } = await browserLogin(user.email);
      const cookie = await authCookie();
      const off = await request(app).put(`/api/v1/users/${user.id}`).set('Cookie', cookie).send({ isActive: false });
      expect(off.status).toBe(200);
      expect(await liveTokens(user.id)).toBe(0);

      const on = await request(app).put(`/api/v1/users/${user.id}`).set('Cookie', cookie).send({ isActive: true });
      expect(on.status).toBe(200);
      expect((await agent.get('/api/v1/auth/verify')).body.error.code).toBe('TOKEN_REVOKED');
      expect((await refreshWith(refreshToken)).status).toBe(401);
    });

    it('deleting (soft-deleting) the account', async () => {
      const user = await makeUser();
      await browserLogin(user.email);
      const del = await request(app).delete(`/api/v1/users/${user.id}`).set('Cookie', await authCookie());
      expect(del.status).toBe(200);
      expect(await liveTokens(user.id)).toBe(0);
    });

    it.each([
      ['deactivating', (id: number) => request(app).put(`/api/v1/users/${id}`).send({ isActive: false })],
      ['deleting', (id: number) => request(app).delete(`/api/v1/users/${id}`)],
    ])('%s the account ends its calendar feed and its delegations for good (#819)', async (_label, deactivate) => {
      const [gone, delegate] = [await makeUser(), await makeUser()];
      await admin.query(
        `INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Manager'`,
        [gone.id]
      );
      const { agent } = await browserLogin(gone.email);
      const feed = await agent.post('/api/v1/calendar/tokens').send({ label: 'Phone' });
      const readFeed = async () =>
        (await request(app).get('/api/v1/calendar/feed.ics').query({ token: feed.body.data.token })).status;
      await admin.query(
        `INSERT INTO delegations (delegator_id, delegatee_id, permission_codes, expires_at)
         VALUES (?, ?, '["schedule.manage"]', NOW() + INTERVAL 1 DAY)`,
        [gone.id, delegate.id]
      );
      const { agent: delegateAgent } = await browserLogin(delegate.email);
      const delegated = async () => {
        const { permissions, permissionScopes } = (await delegateAgent.get('/api/v1/auth/verify')).body.data;
        return { held: permissions.includes('schedule.manage'), scope: permissionScopes['schedule.manage'] };
      };
      expect(await readFeed()).toBe(200);
      expect(await delegated()).toEqual({ held: true, scope: null });

      expect((await deactivate(gone.id).set('Cookie', await authCookie())).status).toBe(200);

      expect(await readFeed()).toBe(401);
      expect(await delegated()).toEqual({ held: false, scope: undefined });
      await admin.query('UPDATE users SET is_active = 1 WHERE id = ?', [gone.id]);
      expect(await readFeed()).toBe(401);
      expect(await delegated()).toEqual({ held: false, scope: undefined });
    });

    it('an inactive owner or delegator counts for nothing even when nothing was revoked (#819)', async () => {
      // The state left behind by accounts deactivated before revocation existed.
      const [gone, delegate] = [await makeUser(), await makeUser()];
      const { database } = require('../../config/database');
      const { CalendarService } = require('../../services/CalendarService');
      const { RbacService } = require('../../services/RbacService');
      const calendar = new CalendarService(database.getPool());
      const rbac = new RbacService(database.getPool());
      const { token } = await calendar.createToken(gone.id, 'Phone');
      await admin.query(
        `INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Manager'`,
        [gone.id]
      );
      await admin.query(
        `INSERT INTO delegations (delegator_id, delegatee_id, permission_codes, expires_at)
         VALUES (?, ?, '["schedule.manage"]', NOW() + INTERVAL 1 DAY)`,
        [gone.id, delegate.id]
      );
      await admin.query('UPDATE users SET is_active = 0 WHERE id = ?', [gone.id]);

      expect(await calendar.resolveToken(token)).toBeNull();
      expect(await rbac.getEffectivePermissions(delegate.id)).not.toContain('schedule.manage');
      expect(await rbac.getPermissionScopes(delegate.id)).not.toHaveProperty('schedule.manage');
    });

    it('leaves sessions alone on any other edit', async () => {
      const user = await makeUser();
      const { agent } = await browserLogin(user.email);
      const res = await request(app)
        .put(`/api/v1/users/${user.id}`)
        .set('Cookie', await authCookie())
        .send({ firstName: 'Renamed' });
      expect(res.status).toBe(200);
      expect((await agent.get('/api/v1/auth/verify')).status).toBe(200);
      expect((await agent.post(REFRESH)).status).toBe(200);
    });

  });

  describe('concurrent rotation of one refresh token', () => {
    const service = () => {
      const { RefreshTokenService } = require('../../services/RefreshTokenService') as typeof import('../../services/RefreshTokenService');
      const { database } = require('../../config/database');
      return new RefreshTokenService(database.getPool());
    };

    it('lets exactly one of two parallel rotate() calls succeed, without forking the family', async () => {
      const user = await makeUser();
      const tokens = service();
      const { token } = await tokens.issue(user.id);

      const results = await Promise.all([tokens.rotate(token), tokens.rotate(token)]);

      expect(results.filter((r) => r.status === 'rotated')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'superseded')).toHaveLength(1);
      // One live token in the family — the winner's successor — not two.
      expect(await liveTokens(user.id)).toBe(1);
    });

    it('answers the loser of a parallel HTTP refresh with 409 and leaves the winner usable', async () => {
      const user = await makeUser();
      const { refreshToken } = await browserLogin(user.email);

      const [a, b] = await Promise.all([refreshWith(refreshToken), refreshWith(refreshToken)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      const winner = a.status === 200 ? a : b;
      expect(loser.body.error.code).toBe('REFRESH_SUPERSEDED');
      // The loser must not clear the cookie: in a browser the jar is shared,
      // and it may already hold the winner's successor.
      expect(setCookieValue(loser, 'refresh_token')).toBeUndefined();

      const successor = setCookieValue(winner, 'refresh_token')!;
      expect((await refreshWith(successor)).status).toBe(200);
    });

    it("lets a victim left with a superseded token end the thief's session by logging out", async () => {
      const user = await makeUser();
      const { refreshToken: stolen } = await browserLogin(user.email);

      // The thief rotates first and holds the live successor...
      const thief = await refreshWith(stolen);
      expect(thief.status).toBe(200);
      const thiefSuccessor = setCookieValue(thief, 'refresh_token')!;
      // ...so the victim, inside the grace window, only ever sees 409.
      expect((await refreshWith(stolen)).status).toBe(409);

      // The victim's client gives up and logs out with the cookie it still
      // holds — sent to the logout path exactly as a browser would.
      const out = await request(app).post(LOGOUT).set('Cookie', `refresh_token=${stolen}`);
      expect(out.status).toBe(200);
      expect((await refreshWith(thiefSuccessor)).status).toBe(401);
      expect(await liveTokens(user.id)).toBe(0);
    });

    it('cannot deadlock with a password change that revokes the same tokens', async () => {
      const user = await makeUser();
      const tokens = service();
      const { token } = await tokens.issue(user.id);
      const other = await mysql.createConnection({ ...DB, database: ITEST_DB });
      try {
        // What a password change does: lock the users row, then revoke the tokens.
        await other.beginTransaction();
        await other.query('UPDATE users SET first_name = ? WHERE id = ?', ['Locked', user.id]);
        const rotation = tokens.rotate(token);
        await new Promise((resolve) => setTimeout(resolve, 300)); // let the rotation block on its locks
        await other.query(
          'UPDATE refresh_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL',
          [user.id]
        );
        await other.commit();
        // The rotation waited for the password change and then found its token revoked.
        await expect(rotation).resolves.toEqual({ status: 'invalid' });
      } finally {
        await other.end();
      }
    });

    it('still treats a replay outside the grace window as reuse and revokes the family', async () => {
      const user = await makeUser();
      const tokens = service();
      const { token } = await tokens.issue(user.id);
      expect((await tokens.rotate(token)).status).toBe('rotated');
      await admin.query(
        'UPDATE refresh_tokens SET revoked_at = revoked_at - INTERVAL 1 MINUTE WHERE user_id = ? AND revoked_at IS NOT NULL',
        [user.id]
      );

      expect((await tokens.rotate(token)).status).toBe('invalid');
      expect(await liveTokens(user.id)).toBe(0);
    });
  });
});

/**
 * Working-time limits reach the optimizer through the chain ComplianceEngine
 * uses (#838, #883), against the real schema and the real engine.
 *
 * The problem used to state 8 h of rest for everyone and COALESCE(..., 40) /
 * COALESCE(..., 5) for anyone without a preference row, so neither an 11 h
 * contract nor the organization's own policy changed what was generated —
 * and ComplianceEngine then flagged the turnarounds the optimizer produced.
 *
 * Each case is a department of one person and two shifts leaving a 9 h
 * turnaround, generated through the endpoint. Under 8 h that person works
 * both; under 11 h, only one.
 */
describe('working-time limits reach the optimizer (#838, #883)', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  /** The default two shifts: 14:00-22:00, then 07:00-15:00 the next day — 9 h between them. */
  const TURNAROUND: Array<[number, string, string]> = [
    [61, '14:00:00', '22:00:00'],
    [62, '07:00:00', '15:00:00'],
  ];

  /**
   * A draft schedule whose only candidate is a new user, with the given shifts
   * as [days from today, start, end]; returns both ids.
   */
  const loneCandidateSchedule = async (
    shifts: Array<[number, string, string]> = TURNAROUND
  ): Promise<{ scheduleId: number; personId: number }> => {
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, description, is_active) VALUES (?, 'limits', 1)`,
      [`limits-${tag()}`]
    );
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Rest', 'Limited', 1)`,
      [`limits-${tag()}@example.com`]
    );
    await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`, [
      person.insertId,
      dept.insertId,
    ]);
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE() + INTERVAL 60 DAY, CURDATE() + INTERVAL 66 DAY, ?, 'draft', ?)`,
      [`limits-${tag()}`, dept.insertId, userId]
    );
    for (const [days, start, end] of shifts) {
      await admin.query(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, CURDATE() + INTERVAL ? DAY, ?, ?, 1, 1, 'open')`,
        [sc.insertId, dept.insertId, days, start, end]
      );
    }
    return { scheduleId: sc.insertId, personId: person.insertId };
  };

  /** Runs `body` with a global policy in force, removing it afterwards. */
  const withPolicy = async (key: string, value: object, body: () => Promise<void>): Promise<void> => {
    const [policy] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO policies (scope_type, scope_id, policy_key, policy_value, imposed_by_user_id, is_active)
       VALUES ('global', NULL, ?, ?, ?, 1)`,
      [key, JSON.stringify(value), userId]
    );
    try {
      await body();
    } finally {
      // Global: left in place it would hold every later test to it.
      await admin.query('DELETE FROM policies WHERE id = ?', [policy.insertId]);
    }
  };

  /** A preferences row as PreferencesService creates one: 40 h, 5 days. */
  const defaultPreferences = (personId: number) =>
    admin.query(`INSERT INTO user_preferences (user_id) VALUES (?)`, [personId]);

  const assignContract = async (
    personId: number,
    restHours: number,
    until: string | null = null
  ): Promise<void> => {
    const [contract] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO employment_contracts (name, min_hours_between_shifts, is_active) VALUES (?, ?, 1)`,
      [`${restHours}h rest ${tag()}`, restHours]
    );
    await admin.query(
      `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from, effective_to)
       VALUES (?, ?, CURDATE(), ${until ?? 'NULL'})`,
      [personId, contract.insertId]
    );
  };

  const generate = async (scheduleId: number) => {
    const res = await request(app)
      .post(`/api/v1/schedules/${scheduleId}/generate`)
      .set('Cookie', await authCookie())
      .send({});
    expect(res.status).toBe(200);
    return res.body.data as { assignmentsCreated: number; engine: string };
  };

  it('gives the 9 h turnaround to someone with nothing configured beyond the 8 h setting', async () => {
    const { scheduleId } = await loneCandidateSchedule();
    expect((await generate(scheduleId)).assignmentsCreated).toBe(2);
  });

  it.each([
    ['', true],
    [', also once made inactive (#1230)', false],
  ])('refuses it to someone whose contract requires 11 h of rest%s', async (_when, isActive) => {
    const { scheduleId, personId } = await loneCandidateSchedule();
    await assignContract(personId, 11);
    await admin.query(
      `UPDATE employment_contracts SET is_active = ?
        WHERE id = (SELECT contract_id FROM user_employment_contracts WHERE user_id = ?)`,
      [isActive, personId]
    );

    expect((await generate(scheduleId)).assignmentsCreated).toBe(1);

    const [[left]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id FROM shifts s WHERE schedule_id = ?
          AND NOT EXISTS (SELECT 1 FROM shift_assignments sa WHERE sa.shift_id = s.id)`,
      [scheduleId]
    );
    const { AssignmentService } = require('../../services/AssignmentService');
    const { database } = require('../../config/database');
    await expect(
      new AssignmentService(database.getPool()).createAssignment({ shiftId: left.id, userId: personId })
    ).rejects.toThrow('11h required');
  });

  it.each([
    ['after', 90, 2],
    ['before', 60, 1],
  ])('uses the limits of the day when a change of contract comes %s the schedule', async (_when, days, created) => {
    const { scheduleId, personId } = await loneCandidateSchedule();
    await assignContract(personId, 8);
    const [stricter] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO employment_contracts (name, min_hours_between_shifts, is_active) VALUES (?, 11, 1)`,
      [`changed ${tag()}`]
    );
    const [[{ day }]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT DATE_FORMAT(CURDATE() + INTERVAL ? DAY, '%Y-%m-%d') AS day`,
      [days]
    );
    const changed = await request(app)
      .post(`/api/v1/employment-contracts/users/${personId}`)
      .set('Cookie', await authCookie())
      .send({ contractId: stricter.insertId, effectiveFrom: day });
    expect(changed.status).toBe(201);

    expect((await generate(scheduleId)).assignmentsCreated).toBe(created);
  });

  it("refuses it under the organization's 11 h rest policy", async () => {
    const { scheduleId } = await loneCandidateSchedule();
    await withPolicy('min_rest_hours', { hours: 11 }, async () => {
      expect((await generate(scheduleId)).assignmentsCreated).toBe(1);
    });
  });

  it('lists a policy with the names of its scope, its skills and its owner', async () => {
    const cookie = await authCookie();
    const [skill] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO skills (name) VALUES ('Policy skill B'), ('Policy skill A')`
    );
    const created = await request(app).post('/api/v1/policies').set('Cookie', cookie).send({
      scopeType: 'org_unit',
      scopeId: orgUnitId,
      policyKey: 'skill_required',
      policyValue: { skillIds: [skill.insertId, skill.insertId + 1] },
    });
    try {
      const [[names]] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT ou.name AS unit, CONCAT(u.first_name, ' ', u.last_name) AS owner
           FROM org_units ou, users u WHERE ou.id = ? AND u.id = ?`,
        [orgUnitId, userId]
      );
      const list = await request(app).get('/api/v1/policies').set('Cookie', cookie);
      expect(list.body.data.find((p: { id: number }) => p.id === created.body.data.id)).toMatchObject({
        scopeName: names.unit,
        skillNames: 'Policy skill A, Policy skill B',
        imposedByName: names.owner,
      });
    } finally {
      await request(app).delete(`/api/v1/policies/${created.body.data.id}`).set('Cookie', cookie);
    }
  });

  it('applies a policy saved through the API, and keeps it when an edit is malformed', async () => {
    const { scheduleId } = await loneCandidateSchedule();
    const cookie = await authCookie();
    const created = await request(app).post('/api/v1/policies').set('Cookie', cookie)
      .send({ scopeType: 'global', policyKey: 'min_rest_hours', policyValue: { hours: 11 } });
    expect(created.status).toBe(201);
    const path = `/api/v1/policies/${created.body.data.id}`;
    try {
      const edited = await request(app).put(path).set('Cookie', cookie).send({ policyValue: { hours: '8' } });
      expect(edited.status).toBe(400);
      expect((await generate(scheduleId)).assignmentsCreated).toBe(1);
    } finally {
      await request(app).delete(path).set('Cookie', cookie);
    }
  });

  it('refuses it under an 11 h policy to someone whose 8 h contract ends before the turnaround', async () => {
    // The contract covers the first shift's day but not the second's; the
    // policy governs the day it does not cover — and is a ceiling anyway.
    const { scheduleId, personId } = await loneCandidateSchedule();
    await assignContract(personId, 8, 'CURDATE() + INTERVAL 61 DAY');
    await withPolicy('min_rest_hours', { hours: 11 }, async () => {
      expect((await generate(scheduleId)).assignmentsCreated).toBe(1);
    });
  });

  it("does not let a default preferences row lift the organization's weekly-hours policy", async () => {
    // Three 8 h day shifts, two days apart, under a 16 h week.
    const { scheduleId, personId } = await loneCandidateSchedule([
      [61, '09:00:00', '17:00:00'],
      [63, '09:00:00', '17:00:00'],
      [65, '09:00:00', '17:00:00'],
    ]);
    await defaultPreferences(personId);
    await withPolicy('max_hours_week', { hours: 16 }, async () => {
      expect((await generate(scheduleId)).assignmentsCreated).toBe(2);
    });
  });

  it('does not let a default preferences row tighten a contract that matches the policy', async () => {
    // EU-preset shape: 48 h policy, 48 h contract, and the 40 h every
    // preferences row carries. Five 9 h shifts are 45 h — legal under the
    // contract, refused at the fifth under the preference default.
    const { scheduleId, personId } = await loneCandidateSchedule(
      [61, 62, 63, 64, 65].map((d): [number, string, string] => [d, '08:00:00', '17:00:00'])
    );
    await defaultPreferences(personId);
    const [contract] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO employment_contracts (name, max_hours_per_week, is_active) VALUES (?, 48, 1)`,
      [`48h week ${tag()}`]
    );
    await admin.query(
      `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, CURDATE())`,
      [personId, contract.insertId]
    );
    await withPolicy('max_hours_week', { hours: 48 }, async () => {
      expect((await generate(scheduleId)).assignmentsCreated).toBe(5);
    });
  });

  it('asks for the break a policy requires wherever a shift is saved, and leaves it out of the hours (#1339)', async () => {
    const { scheduleId, personId } = await loneCandidateSchedule([]);
    const cookie = await authCookie();
    const send = (method: 'post' | 'put', path: string, body: object) =>
      request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body);
    const [[{ departmentId, day }]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT department_id AS departmentId, DATE_FORMAT(start_date, '%Y-%m-%d') AS day FROM schedules WHERE id = ?`,
      [scheduleId]
    );
    const nineHours = { departmentId, startTime: '09:00', endTime: '18:00', minStaff: 1, maxStaff: 1 };
    const template = await send('post', '/shifts/templates', { ...nineHours, name: `break-${tag()}` });
    expect(template.body.data).toMatchObject({ breakMinutes: 0 });

    await withPolicy('required_break', { hours: 6, minutes: 30 }, async () => {
      const shift = { ...nineHours, scheduleId, date: day };
      const fill = { templateId: template.body.data.id, startDate: day, endDate: day, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] };
      for (const refused of [
        await send('post', '/shifts', shift),
        await send('post', '/shifts/templates', { ...nineHours, name: 'x' }),
        await send('post', `/schedules/${scheduleId}/shifts/from-template`, fill),
      ]) {
        expect(refused.status).toBe(400);
        expect(refused.body.error.message).toContain('needs a break of at least 30 minutes');
      }

      const saved = await send('post', '/shifts', { ...shift, breakMinutes: 60 });
      expect(saved.status).toBe(201);
      expect(saved.body.data).toMatchObject({ breakMinutes: 60 });
      expect((await send('put', `/shifts/${saved.body.data.id}`, { breakMinutes: 0 })).status).toBe(400);
      expect((await send('put', `/shifts/${saved.body.data.id}`, { notes: 'kept' })).body.data).toMatchObject({ breakMinutes: 60 });

      await admin.query(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [
        saved.body.data.id,
        personId,
      ]);
      const { SHIFT_HOURS_SQL } = require('../../utils/sql');
      const [[counted]] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT ${SHIFT_HOURS_SQL} AS hours FROM shifts s WHERE s.id = ?`,
        [saved.body.data.id]
      );
      expect(Number(counted.hours)).toBe(8);
    });
  });

  it('limits the hours of people whose contract says they work at night (#1340)', async () => {
    const twoDays: Array<[number, string, string]> = [[61, '09:00:00', '17:00:00'], [63, '09:00:00', '17:00:00']];
    // One hour a day on average is six a week: no shift of eight hours fits.
    await withPolicy('max_average_hours_night', { hours: 1, weeks: 1 }, async () => {
      for (const [nightWork, created] of [[true, 0], [false, 2]] as const) {
        const { scheduleId, personId } = await loneCandidateSchedule(twoDays);
        const contract = await request(app)
          .post('/api/v1/employment-contracts')
          .set('Cookie', await authCookie())
          .send({ name: `night-${tag()}`, nightWork });
        expect(contract.body.data).toMatchObject({ nightWork });
        await admin.query(
          `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, '2020-01-01')`,
          [personId, contract.body.data.id]
        );
        expect((await generate(scheduleId)).assignmentsCreated).toBe(created);
      }
    });
  });

  // 8 h a week over 17 weeks are 136 h: 17 shifts of 8 h, wherever they fall in the window.
  it.each([
    ['leaves room for one shift', 16, false, 1],
    ['leaves room for both', 15, false, 2],
    ['and a week of leave leave room for one', 15, true, 1],
  ])('counts months of work towards the average: %s', async (_case, worked, onLeave, created) => {
    const { scheduleId, personId } = await loneCandidateSchedule([
      [61, '09:00:00', '17:00:00'],
      [63, '09:00:00', '17:00:00'],
    ]);
    const past = await loneCandidateSchedule(
      Array.from({ length: worked }, (_, i): [number, string, string] => [i - 40, '09:00:00', '17:00:00'])
    );
    await admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status) SELECT id, ?, 'confirmed' FROM shifts WHERE schedule_id = ?`,
      [personId, past.scheduleId]
    );
    if (onLeave) {
      await admin.query(
        `INSERT INTO time_off_requests (user_id, start_date, end_date, status)
         VALUES (?, CURDATE() - INTERVAL 10 DAY, CURDATE() - INTERVAL 4 DAY, 'approved')`,
        [personId]
      );
    }
    await withPolicy('max_average_hours_week', { hours: 8, weeks: 17 }, async () => {
      expect((await generate(scheduleId)).assignmentsCreated).toBe(created);
      if (created === 2) return;
      const [[left]] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT id FROM shifts s WHERE schedule_id = ?
            AND NOT EXISTS (SELECT 1 FROM shift_assignments sa WHERE sa.shift_id = s.id)`,
        [scheduleId]
      );
      const refused = await request(app)
        .post('/api/v1/assignments')
        .set('Cookie', await authCookie())
        .send({ shiftId: left.id, userId: personId });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('COMPLIANCE_MAX_AVERAGE_HOURS');
    });
  });

  it("does not let a default preferences row lift the organization's consecutive-days policy", async () => {
    const { scheduleId, personId } = await loneCandidateSchedule([
      [61, '09:00:00', '17:00:00'],
      [62, '09:00:00', '17:00:00'],
      [63, '09:00:00', '17:00:00'],
    ]);
    await defaultPreferences(personId);
    await withPolicy('max_consecutive_days', { days: 2 }, async () => {
      expect((await generate(scheduleId)).assignmentsCreated).toBe(2);
    });
  });
});

// #998: the schedule grid had no names because this route sent only a count.
describe('GET /schedules/:id/shifts names the people on each shift', () => {
  const insert = async (sql: string, params: (string | number)[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;

  it('matches the shared contract and leaves out cancelled assignments', async () => {
    const tag = `${Date.now()}${process.hrtime()[1]}`;
    const person = (first: string, last: string) =>
      insert(
        `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', ?, ?, 1)`,
        [`${first}-${tag}@example.com`, first, last]
      );
    const scheduleId = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, '2041-05-01', '2041-05-07', ?, 'draft', ?)`,
      [`grid-${tag}`, departmentId, userId]
    );
    const shift = (day: string) =>
      insert(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, ?, '09:00:00', '17:00:00', 1, 3, 'open')`,
        [scheduleId, departmentId, day]
      );
    const staffed = await shift('2041-05-02');
    const empty = await shift('2041-05-03');
    const assign = (user: number, status: string) =>
      insert('INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, ?)', [staffed, user, status]);
    const ada = await person('Ada', 'Lovelace');
    const grace = await person('Grace', 'Hopper');
    const adaAssignment = await assign(ada, 'confirmed');
    const graceAssignment = await assign(grace, 'pending');
    await assign(await person('Alan', 'Turing'), 'cancelled');

    const res = await request(app).get(`/api/v1/schedules/${scheduleId}/shifts`).set('Cookie', await authCookie());

    expect(res.status).toBe(200);
    expect(scheduleWithShiftsSchema.parse(res.body.data).shifts).toEqual([
      expect.objectContaining({
        id: staffed,
        date: '2041-05-02',
        assignedStaff: 2,
        assignments: [
          { id: graceAssignment, shiftId: staffed, userId: grace, userName: 'Grace Hopper', shiftDate: '2041-05-02', status: 'pending' },
          { id: adaAssignment, shiftId: staffed, userId: ada, userName: 'Ada Lovelace', shiftDate: '2041-05-02', status: 'confirmed' },
        ],
      }),
      expect.objectContaining({ id: empty, assignedStaff: 0, assignments: [] }),
    ]);

    // A cancelled shift is not planned work, so the schedule does not count it.
    await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, '2041-05-04', '09:00:00', '17:00:00', 1, 3, 'cancelled')`,
      [scheduleId, departmentId]
    );
    const read = async (path: string) =>
      (await request(app).get(`/api/v1/${path}`).set('Cookie', await authCookie())).body.data;
    expect(await read(`schedules/${scheduleId}`)).toMatchObject({ id: scheduleId, totalShifts: 2, totalAssignments: 2 });
    for (const list of [`schedules/user/${ada}`, 'schedules?startDate=2041-05-01&endDate=2041-05-07&page=1&pageSize=5']) {
      const [listed, ...others] = await read(list);
      expect(others).toEqual([]);
      expect(listed.id).toBe(scheduleId);
      expect(listed).not.toHaveProperty('totalShifts');
    }
    const shifts: { assignedStaff: number }[] = await read(`shifts?scheduleId=${scheduleId}&page=1&pageSize=5`);
    expect(shifts.map((s) => s.assignedStaff)).toEqual([2, 0, 0]);
  });
});

describe('attendance punches against the real schema (#851, #978)', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;
  const SQUARE = JSON.stringify([{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }, { lat: 1, lng: 0 }]);

  const attendanceService = () => {
    const { AttendanceService } = require('../../services/AttendanceService');
    const { database } = require('../../config/database');
    return new AttendanceService(database.getPool());
  };

  const newPerson = async (inDepartmentId: number | null = null): Promise<number> => {
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Punch', 'Clock', 1)`,
      [`punch-${tag()}@example.com`]
    );
    if (inDepartmentId !== null) {
      await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`, [
        person.insertId,
        inDepartmentId,
      ]);
    }
    return person.insertId;
  };

  /** A department with one active geofence around (0..1, 0..1). */
  const fencedDepartment = async (): Promise<number> => {
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, description, is_active) VALUES (?, 'fenced', 1)`,
      [`fenced-${tag()}`]
    );
    await admin.query(
      `INSERT INTO department_geofences (department_id, name, polygon, is_active) VALUES (?, 'Site', ?, 1)`,
      [dept.insertId, SQUARE]
    );
    return dept.insertId;
  };

  const kioskDevice = async (inDepartmentId: number): Promise<number> => {
    const [device] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO kiosk_devices (name, department_id, token_hash, is_active) VALUES ('Lobby tablet', ?, ?, 1)`,
      [inDepartmentId, tag().padEnd(64, '0').slice(0, 64)]
    );
    return device.insertId;
  };

  it('lists the records of a range of dates, and the open one whatever its date (#1215)', async () => {
    const personId = await newPerson();
    for (const [clockIn, clockOut] of [
      ['2025-04-01 08:00:00', null],
      ['2025-05-01 08:00:00', '2025-05-01 16:00:00'],
      ['2025-06-01 08:00:00', '2025-06-01 16:00:00'],
    ]) {
      await admin.query(`INSERT INTO attendance_records (user_id, clock_in, clock_out) VALUES (?, ?, ?)`, [
        personId,
        clockIn,
        clockOut,
      ]);
    }
    const count = async (query: string): Promise<number> => {
      const res = await request(app)
        .get(`/api/v1/attendance?userId=${personId}&${query}`)
        .set('Cookie', await authCookie());
      expect(res.status).toBe(200);
      return res.body.data.length;
    };
    expect(await count('startDate=2025-05-01')).toBe(2);
    expect(await count('endDate=2025-05-01')).toBe(2);
    expect(await count('startDate=2025-05-01&endDate=2025-05-01')).toBe(1);
    expect(await count('open=true')).toBe(1);
    expect(await count('open=true&startDate=2025-05-01')).toBe(0);
  });

  it('leaves exactly one open record when eight clock-ins race for one user', async () => {
    // The open-record check and the INSERT are separate statements, so every
    // request can pass the check before any of them inserts. Only a unique
    // key makes "one open record per user" hold under concurrency.
    const personId = await newPerson();
    const service = attendanceService();
    const { ConflictError } = require('../../errors');

    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => service.clockIn(personId)));

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(ConflictError);
    }
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS open_count FROM attendance_records WHERE user_id = ? AND clock_out IS NULL`,
      [personId]
    );
    expect(Number(rows[0].open_count)).toBe(1);
  });

  it('accepts a kiosk punch in a geofenced department and stores its source and device', async () => {
    const departmentInFence = await fencedDepartment();
    const deviceId = await kioskDevice(departmentInFence);
    const personId = await newPerson(departmentInFence);

    const result = await attendanceService().punch(personId, deviceId);

    expect(result.action).toBe('clocked_in');
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT source, kiosk_device_id FROM attendance_records WHERE id = ?`,
      [result.record.id]
    );
    expect(rows[0]).toMatchObject({ source: 'kiosk', kiosk_device_id: deviceId });
    const [audit] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT after_snapshot FROM audit_logs
        WHERE action = 'attendance.clock_in' AND entity_type = 'attendance_record' AND entity_id = ?`,
      [result.record.id]
    );
    const snapshot = audit[0].after_snapshot;
    expect(typeof snapshot === 'string' ? JSON.parse(snapshot) : snapshot).toMatchObject({
      source: 'kiosk',
      kioskDeviceId: deviceId,
    });
  });

  it('stores the matched fence of a self clock-in and never its coordinates (#1051)', async () => {
    const departmentId = await fencedDepartment();
    const [fences] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id FROM department_geofences WHERE department_id = ?`,
      [departmentId]
    );
    const insider = await newPerson(departmentId);
    const outsider = await newPerson(departmentId);
    const { ValidationError } = require('../../errors');

    await attendanceService().clockIn(insider, null, { lat: 0.4321987, lng: 0.4321987 });
    await expect(
      attendanceService().clockIn(outsider, null, { lat: 5.4321987, lng: 5.4321987 })
    ).rejects.toBeInstanceOf(ValidationError);

    const [records] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT * FROM attendance_records WHERE user_id IN (?, ?)`,
      [insider, outsider]
    );
    const [audit] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT * FROM audit_logs WHERE user_id IN (?, ?)`,
      [insider, outsider]
    );
    expect(records).toHaveLength(1);
    expect(records[0].geofence_id).toBe(fences[0].id);
    expect(audit).toHaveLength(2);
    expect(JSON.stringify([records, audit])).not.toMatch(/4321987|latitude|longitude/);
  });

  it('ignores the second tap of a kiosk double tap at both ends of a shift', async () => {
    const departmentId = await fencedDepartment();
    const deviceId = await kioskDevice(departmentId);
    const personId = await newPerson(departmentId);
    const service = attendanceService();

    const start = await service.punch(personId, deviceId);
    const startAgain = await service.punch(personId, deviceId);
    await admin.query(`UPDATE attendance_records SET clock_in = clock_in - INTERVAL 8 HOUR WHERE id = ?`, [
      start.record.id,
    ]);
    const end = await service.punch(personId, deviceId);
    const endAgain = await service.punch(personId, deviceId);

    expect([start, startAgain, end, endAgain].map((punch) => punch.action)).toEqual([
      'clocked_in',
      'clocked_in',
      'clocked_out',
      'clocked_out',
    ]);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id FROM attendance_records WHERE user_id = ?`,
      [personId]
    );
    expect(rows.map((row) => row.id)).toEqual([start.record.id]);
  });

  it('still rejects a self clock-in without a location in a geofenced department', async () => {
    const personId = await newPerson(await fencedDepartment());
    const { ValidationError } = require('../../errors');

    await expect(attendanceService().clockIn(personId)).rejects.toBeInstanceOf(ValidationError);
  });

  it('corrects a forgotten clock-out, keeps the old times in the audit log and counts the hours once approved (#1027)', async () => {
    const cookie = await authCookie();
    const personId = await newPerson();
    const [open] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO attendance_records (user_id, clock_in) VALUES (?, '2025-04-01 22:00:00')`,
      [personId]
    );
    const correct = (body: Record<string, unknown>) =>
      request(app).post(`/api/v1/attendance/${open.insertId}/correct`).set('Cookie', cookie).send(body);
    const actualHours = async (): Promise<number> => {
      const res = await request(app)
        .get('/api/v1/attendance/cost-estimate?startDate=2025-04-01&endDate=2025-04-01')
        .set('Cookie', cookie);
      return res.body.data.actualHours;
    };
    const [[stored]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT clock_in FROM attendance_records WHERE id = ?`,
      [open.insertId]
    );
    const clockIn = stored.clock_in as Date;
    const clockOut = new Date(clockIn.getTime() + 7.5 * 3_600_000);

    const corrected = await correct({ clockIn, clockOut, reason: 'Forgot to clock out' });
    expect(corrected.status).toBe(200);
    expect(corrected.body.data).toMatchObject({
      clockIn: clockIn.toISOString(),
      clockOut: clockOut.toISOString(),
      status: 'pending',
    });
    expect(await actualHours()).toBe(0);

    await request(app).post(`/api/v1/attendance/${open.insertId}/approve`).set('Cookie', cookie).send({}).expect(200);
    expect(await actualHours()).toBe(7.5);

    const log = await request(app)
      .get(`/api/v1/audit-logs?action=attendance.correct&entityId=${open.insertId}`)
      .set('Cookie', cookie);
    expect(log.body.data.items).toEqual([
      expect.objectContaining({
        userId,
        justification: 'Forgot to clock out',
        beforeSnapshot: { clockIn: clockIn.toISOString(), clockOut: null, shiftAssignmentId: null, status: 'pending' },
      }),
    ]);
  });

  it('links a corrected record to the shift of its day, so a move is not reported as late (#1278)', async () => {
    const personId = await newPerson();
    const [schedule] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, department_id, start_date, end_date, status, created_by)
       VALUES (?, ?, '2025-09-01', '2025-09-07', 'published', ?)`,
      [`corrected-${tag()}`, await fencedDepartment(), userId]
    );
    const assignmentOn = async (day: string, start: string, end: string): Promise<number> => {
      const [shift] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff)
         SELECT id, department_id, ?, ?, ?, 1, 1 FROM schedules WHERE id = ?`,
        [day, start, end, schedule.insertId]
      );
      const [assignment] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
        [shift.insertId, personId]
      );
      return assignment.insertId;
    };
    const morning = await assignmentOn('2025-09-02', '06:00', '10:00');
    await assignmentOn('2025-09-02', '18:00', '22:00');
    const other = await assignmentOn('2025-09-03', '14:00', '18:00');
    const [record] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO attendance_records (user_id, shift_assignment_id, clock_in, clock_out)
       VALUES (?, ?, '2025-09-02 06:00:00', '2025-09-02 10:00:00')`,
      [personId, morning]
    );
    /** The link after moving the record to these hours, and what the anomaly list says about it. */
    const move = async (day: string, from: string, to: string) => {
      const { shiftAssignmentId } = await attendanceService().correct(record.insertId, userId, {
        clockIn: new Date(`${day}T${from}`),
        clockOut: new Date(`${day}T${to}`),
        reason: 'Wrong day',
      });
      const anomalies: Array<{ userId: number; type: string }> = await attendanceService().detectAnomalies('2025-09-01', '2025-09-07');
      return [shiftAssignmentId, anomalies.filter((a) => a.userId === personId).map((a) => a.type)];
    };

    expect(await move('2025-09-02', '06:05:00', '10:00:00')).toEqual([morning, []]);
    expect(await move('2025-09-03', '14:00:00', '18:00:00')).toEqual([other, []]);
    expect(await move('2025-09-04', '14:00:00', '18:00:00')).toEqual([null, ['unmatched_punch']]);
  });

  it('lets only one of two overlapping corrections of one person through (#1027)', async () => {
    const personId = await newPerson();
    const recordOn = async (day: string): Promise<number> => {
      const [record] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO attendance_records (user_id, clock_in, clock_out) VALUES (?, ?, ?)`,
        [personId, `${day} 08:00:00`, `${day} 12:00:00`]
      );
      return record.insertId;
    };
    const ids = [await recordOn('2025-05-01'), await recordOn('2025-05-02')];
    const times = { clockIn: new Date('2025-05-05T08:00:00Z'), clockOut: new Date('2025-05-05T12:00:00Z'), reason: 'x' };

    const outcomes = await Promise.allSettled(ids.map((id) => attendanceService().correct(id, userId, times)));

    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  describe('closing a period (#1030)', () => {
    const timesheets = () => {
      const { TimesheetService } = require('../../services/TimesheetService');
      const { database } = require('../../config/database');
      return new TimesheetService(database.getPool());
    };

    const newUnit = async (...people: number[]): Promise<number> => {
      const [unit] = await admin.query<mysql.ResultSetHeader>(`INSERT INTO org_units (name) VALUES (?)`, [`unit-${tag()}`]);
      for (const personId of people) {
        await admin.query(`INSERT INTO user_org_units (user_id, org_unit_id) VALUES (?, ?)`, [personId, unit.insertId]);
      }
      return unit.insertId;
    };

    const workedOn = async (personId: number, day: string, from: string, hours: number, status = 'approved'): Promise<number> => {
      const [record] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO attendance_records (user_id, clock_in, clock_out, status)
         VALUES (?, TIMESTAMP(?, ?), TIMESTAMP(?, ?) + INTERVAL ? HOUR, ?)`,
        [personId, day, from, day, from, hours, status]
      );
      return record.insertId;
    };

    const hoursOf = (line: Record<string, unknown>) => [line.totalHours, line.overtimeHours, line.nightHours, line.sundayHours];

    // 2025-06-02 is a Monday.
    it('stores the hours by category, refuses corrections, exports them and can be reopened', async () => {
      const cookie = await authCookie();
      const personId = await newPerson();
      const orgUnitId = await newUnit(personId, await newPerson());
      const [contract] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO employment_contracts (name, max_hours_per_week) VALUES (?, 20)`,
        [`part-time-${tag()}`]
      );
      await admin.query(
        `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, '2025-01-01')`,
        [personId, contract.insertId]
      );
      // The Monday is before the period and only fills the week: 8 of 20 hours.
      await workedOn(personId, '2025-06-02', '08:00:00', 8);
      await workedOn(personId, '2025-06-04', '08:00:00', 8);
      const night = await workedOn(personId, '2025-06-07', '22:00:00', 8, 'pending');
      const period = { orgUnitId, startDate: '2025-06-03', endDate: '2025-06-08' };
      const post = (path: string, body: object) =>
        request(app).post(`/api/v1/attendance/${path}`).set('Cookie', cookie).send(body);
      const get = (path: string) => request(app).get(`/api/v1/attendance/${path}`).set('Cookie', cookie);

      const refused = await post('periods', period);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toMatch(/1 pending/);

      await post(`${night}/approve`, {}).expect(200);
      // The contract still sets the overtime once nobody new can be put on it (#1230).
      for (const isActive of [true, false]) {
        await admin.query('UPDATE employment_contracts SET is_active = ? WHERE id = ?', [isActive, contract.insertId]);
        const open = await get(`timesheet?orgUnitId=${orgUnitId}&startDate=${period.startDate}&endDate=${period.endDate}`);
        const line = open.body.data.lines.find((l: { userId: number }) => l.userId === personId);
        expect({ isActive, overtime: line.overtimeHours }).toEqual({ isActive, overtime: 4 });
      }
      const closed = await post('periods', period).expect(201);
      expect(closed.body.data).toMatchObject(period);
      const periodId = closed.body.data.id as number;

      const sheet = await get(`timesheet?orgUnitId=${orgUnitId}&startDate=${period.startDate}&endDate=${period.endDate}`);
      expect(sheet.body.data).toMatchObject({ closedPeriodId: periodId, pendingRecords: 0 });
      const lines = sheet.body.data.lines as Array<Record<string, unknown>>;
      expect(hoursOf(lines.find((line) => line.userId === personId)!)).toEqual([16, 4, 8, 6]);
      expect(lines).toHaveLength(2);

      const times = { clockIn: '2025-06-05T08:00:00Z', clockOut: '2025-06-05T10:00:00Z', reason: 'Late change' };
      await post(`${night}/correct`, times).expect(409);
      await post('periods', { ...period, startDate: '2025-06-08', endDate: '2025-06-09' }).expect(409);

      const file = await get(`periods/${periodId}/export`).expect(200);
      expect(file.text).toContain('Ordinary Hours,Overtime Hours,Total Hours,Of Which Night,Of Which Sunday');
      expect(file.text).toContain(`${personId},Punch Clock,2025-06-03,2025-06-08,12,4,16,8,6`);

      await request(app).delete(`/api/v1/attendance/periods/${periodId}`).set('Cookie', cookie).expect(200);
      await post(`${night}/correct`, times).expect(200);
    });

    it('counts a person of two units in the one that closes first', async () => {
      const personId = await newPerson();
      const [first, second] = [await newUnit(personId), await newUnit(personId)];
      await workedOn(personId, '2025-06-10', '08:00:00', 8);
      const days = { startDate: '2025-06-09', endDate: '2025-06-15' };

      await timesheets().close({ orgUnitId: first, ...days }, userId);

      const other = await timesheets().getTimesheet({ orgUnitId: second, ...days });
      expect(other.lines.map(hoursOf)).toEqual([[0, 0, 0, 0]]);
    });

    it('counts a day a reviewer adds once it is approved, and refuses one in a closed period (#1191)', async () => {
      const cookie = await authCookie();
      const personId = await newPerson();
      const period = { orgUnitId: await newUnit(personId), startDate: '2025-08-04', endDate: '2025-08-10' };
      const post = (path: string, body: object) =>
        request(app).post(`/api/v1/attendance${path}`).set('Cookie', cookie).send(body);
      const add = (day: string) =>
        post('', { userId: personId, clockIn: `${day}T08:00:00Z`, clockOut: `${day}T16:00:00Z`, reason: 'Forgot to punch' });
      const hours = async () => (await timesheets().getTimesheet(period)).lines.map(hoursOf);

      const added = await add('2025-08-05').expect(201);
      expect(added.body.data).toMatchObject({ userId: personId, status: 'pending', source: 'manual' });
      expect(await hours()).toEqual([[0, 0, 0, 0]]);
      await add('2025-08-05').expect(409);

      await post(`/${added.body.data.id}/approve`, {}).expect(200);
      expect(await hours()).toEqual([[8, 0, 0, 0]]);
      const log = await request(app)
        .get(`/api/v1/audit-logs?action=attendance.add&entityId=${added.body.data.id}`)
        .set('Cookie', cookie);
      expect(log.body.data.items).toEqual([expect.objectContaining({ userId, justification: 'Forgot to punch' })]);

      await post('/periods', period).expect(201);
      const refused = await add('2025-08-06').expect(409);
      expect(refused.body.error.message).toMatch(/closed attendance period/);
    });

    it('never closes over a record added at the same time to a person who has none (#1191)', async () => {
      for (let day = 1; day <= 5; day++) {
        const date = `2025-09-0${day}`;
        const personId = await newPerson();
        const orgUnitId = await newUnit(personId);
        const times = { clockIn: new Date(`${date}T08:00:00Z`), clockOut: new Date(`${date}T09:00:00Z`), reason: 'x' };

        const outcomes = await Promise.allSettled([
          timesheets().close({ orgUnitId, startDate: date, endDate: date }, userId),
          attendanceService().add(personId, userId, times),
        ]);

        expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
      }
    });

    it('never closes over a correction made at the same time', async () => {
      for (let day = 1; day <= 5; day++) {
        const date = `2025-07-0${day}`;
        const personId = await newPerson();
        const orgUnitId = await newUnit(personId);
        const recordId = await workedOn(personId, date, '08:00:00', 8);
        const times = { clockIn: new Date(`${date}T08:00:00Z`), clockOut: new Date(`${date}T09:00:00Z`), reason: 'x' };

        const outcomes = await Promise.allSettled([
          timesheets().close({ orgUnitId, startDate: date, endDate: date }, userId),
          attendanceService().correct(recordId, userId, times),
        ]);

        // Either the period closed and the correction was refused, or the
        // corrected record is pending and the period stayed open.
        expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
      }
    });
  });
});

describe('a module that is off leaves the core alone (#755)', () => {
  const pool = () => require('../../config/database').database.getPool();
  const setModule = (code: string, isEnabled: boolean) =>
    admin.query('UPDATE modules SET is_enabled = ? WHERE code = ?', [isEnabled, code]);
  const count = async (sql: string, id: number): Promise<number> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(sql, [id]);
    return Number(rows[0].n);
  };
  let personId: number;

  beforeAll(async () => {
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES ('modules-off@example.com', 'x', 'Modules', 'Off', 1)`
    );
    personId = person.insertId;
  });

  afterEach(() => admin.query(`UPDATE modules SET is_enabled = 1 WHERE code IN ('kiosk', 'integrations')`));

  it('does not hold a clock-in to a geofence nobody can manage', async () => {
    const { AttendanceService } = require('../../services/AttendanceService');
    const { ValidationError } = require('../../errors');
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, is_active) VALUES ('Modules off', 1)`
    );
    await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`, [personId, dept.insertId]);
    await admin.query(
      `INSERT INTO department_geofences (department_id, name, polygon, is_active) VALUES (?, 'Site', ?, 1)`,
      [dept.insertId, JSON.stringify([{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }])]
    );
    const service = new AttendanceService(pool());

    await setModule('kiosk', true);
    await expect(service.clockIn(personId)).rejects.toBeInstanceOf(ValidationError);
    await setModule('kiosk', false);
    await expect(service.clockIn(personId)).resolves.toMatchObject({ status: 'pending' });
  });

  it('queues no webhook delivery', async () => {
    const { WebhookService } = require('../../services/WebhookService');
    const service = new WebhookService(pool());
    const { subscription } = await service.create({ url: 'https://example.com/hook', eventTypes: ['schedule.published'] }, null);
    const deliveries = () => count('SELECT COUNT(*) AS n FROM webhook_deliveries WHERE subscription_id = ?', subscription.id);

    await setModule('integrations', false);
    await service.dispatch('schedule.published', {});
    expect(await deliveries()).toBe(0);
    await setModule('integrations', true);
    await service.dispatch('schedule.published', {});
    expect(await deliveries()).toBe(1);
    expect(await service.listDeliveries(subscription.id)).toEqual([
      expect.objectContaining({ eventType: 'schedule.published', status: 'pending', attempts: 0, responseStatus: null, lastError: null }),
    ]);
  });

  it('queues no native push', async () => {
    const { config } = require('../../config');
    const { NotificationService } = require('../../services/NotificationService');
    const service = new NotificationService(pool());
    const [device] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO device_push_tokens (user_id, platform, token) VALUES (?, 'android', 'modules-off-token')`,
      [personId]
    );
    const pushes = () => count('SELECT COUNT(*) AS n FROM native_push_outbox WHERE device_token_id = ?', device.insertId);
    const notify = () => service.notify({ userId: personId, type: 'test', title: 'Modules' });

    const fcmServerKey = config.nativePush.fcmServerKey;
    config.nativePush.fcmServerKey = 'test-key';
    try {
      await setModule('integrations', false);
      await notify();
      expect(await pushes()).toBe(0);
      await setModule('integrations', true);
      await notify();
      expect(await pushes()).toBe(1);
    } finally {
      config.nativePush.fcmServerKey = fcmServerKey;
    }
  });
});

/**
 * A generated schedule passes the check a manual assignment gets (#963).
 *
 * The HTTP workforce simulation found or-tools schedules — not degraded —
 * that ComplianceEngine flagged on the same data: 0 h of rest from a night
 * shift into the next morning, weekly hours and consecutive days over the
 * limit, and a loaned person planned by two units with too little rest. The
 * engines were not at fault: each run was compliant with the problem it was
 * given, and the problem left out work the person already had —
 *
 *   - live assignments already on the draft being generated (a manual one, or
 *     an earlier run's: a second generate stacked a whole second solution on
 *     the first), which were neither inputs nor replaced;
 *   - assignments in ANOTHER unit's draft, which the cross-schedule read
 *     skipped because only published schedules counted.
 *
 * Each case below is judged exactly as the simulation judged it: every live
 * assignment on the generated schedule is re-checked with
 * `findUnplaceable`, the check a manual assignment goes through.
 */
describe('generated schedules satisfy ComplianceEngine (#963)', () => {
  const tag = (): string => `${Date.now()}${process.hrtime()[1]}`;

  const department = async (withOrgUnit = false): Promise<{ id: number; orgUnitId: number | null }> => {
    let unitId: number | null = null;
    if (withOrgUnit) {
      const [unit] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO org_units (name, description, parent_id, manager_user_id, is_active)
         VALUES (?, 'compliance', NULL, NULL, 1)`,
        [`compliance-${tag()}`]
      );
      unitId = unit.insertId;
    }
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO departments (name, description, is_active, org_unit_id) VALUES (?, 'compliance', 1, ?)`,
      [`compliance-${tag()}`, unitId]
    );
    return { id: dept.insertId, orgUnitId: unitId };
  };

  const person = async (deptId: number): Promise<number> => {
    const [row] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Compliance', 'Checked', 1)`,
      [`compliance-${tag()}@example.com`]
    );
    await admin.query(`INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)`, [
      row.insertId,
      deptId,
    ]);
    return row.insertId;
  };

  /** A draft schedule over [first, last] days from today. */
  const draft = async (deptId: number, first: number, last: number): Promise<number> => {
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE() + INTERVAL ? DAY, CURDATE() + INTERVAL ? DAY, ?, 'draft', ?)`,
      [`compliance-${tag()}`, first, last, deptId, userId]
    );
    return sc.insertId;
  };

  const shift = async (
    onSchedule: number,
    deptId: number,
    day: number,
    start: string,
    end: string
  ): Promise<number> => {
    const [row] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL ? DAY, ?, ?, 1, 1, 'open')`,
      [onSchedule, deptId, day, start, end]
    );
    return row.insertId;
  };

  /** A live, unpinned assignment — what a manual assignment or an earlier run leaves on a draft. */
  const hold = (onShift: number, personId: number, status = 'pending') =>
    admin.query(
      `INSERT INTO shift_assignments (shift_id, user_id, status, assigned_by) VALUES (?, ?, ?, ?)`,
      [onShift, personId, status, userId]
    );
  const publish = (id: number) =>
    admin.query(`UPDATE schedules SET status = 'published', published_at = NOW() WHERE id = ?`, [id]);

  /** A per-person contract, so no global policy leaks into the rest of the suite. */
  const contract = async (
    personId: number,
    limits: {
      max_hours_per_week?: number;
      max_hours_per_day?: number;
      max_consecutive_days?: number;
      min_hours_between_shifts?: number;
      min_consecutive_days_off?: number;
      min_days_off_per_period?: number;
      min_hours_per_week?: number;
    }
  ): Promise<void> => {
    const columns = Object.keys(limits);
    const [row] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO employment_contracts (name, ${columns.join(', ')}, is_active)
       VALUES (?, ${columns.map(() => '?').join(', ')}, 1)`,
      [`compliance ${tag()}`, ...Object.values(limits)]
    );
    await admin.query(
      `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, CURDATE())`,
      [personId, row.insertId]
    );
  };

  const generate = async (id: number) => {
    const res = await request(app)
      .post(`/api/v1/schedules/${id}/generate`)
      .set('Cookie', await authCookie())
      .send({});
    expect(res.status).toBe(200);
    return res.body.data as {
      assignmentsCreated: number;
      engine: string;
      degraded: boolean;
      degradedReason?: string;
    };
  };

  /** The simulation's re-check: every live assignment on the schedule, as if it were booked now. */
  const complianceViolations = async (id: number): Promise<string[]> => {
    const { findUnplaceable } = require('../../services/placement') as typeof import('../../services/placement');
    const { database } = require('../../config/database');
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT sa.id, sa.user_id, sa.shift_id
         FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id
        WHERE s.schedule_id = ? AND sa.status IN ('pending', 'confirmed')`,
      [id]
    );
    const found: string[] = [];
    for (const row of rows) {
      const [refusal] = await findUnplaceable(
        database.getPool(),
        [{ userId: row.user_id as number, shiftId: row.shift_id as number }],
        { moving: [row.id as number] }
      );
      for (const v of refusal?.violations ?? []) found.push(`assignment ${row.id}: ${v.code} ${v.message}`);
    }
    return found;
  };

  /** Produced by CP-SAT itself, so a violation is not explained by a greedy fallback. */
  const expectOptimum = (result: { engine: string; degraded: boolean }): void => {
    expect(result.engine).toBe('or-tools');
    expect(result.degraded).toBe(false);
  };

  describe('assigning again after a cancellation (#1169)', () => {
    /** A draft with one shift, and the person whose assignment on it was cancelled. */
    const cancelled = async (day: number) => {
      const dept = await department();
      const personId = await person(dept.id);
      const id = await draft(dept.id, day, day);
      const shiftId = await shift(id, dept.id, day, '09:00:00', '17:00:00');
      await hold(shiftId, personId);
      await admin.query(`UPDATE shift_assignments SET status = 'cancelled' WHERE shift_id = ?`, [shiftId]);
      return { id, shiftId, personId };
    };
    const rowsOn = async (shiftId: number) => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        'SELECT id, user_id, status, notes, is_pinned FROM shift_assignments WHERE shift_id = ?',
        [shiftId]
      );
      return rows;
    };

    it('by hand reopens the row, and still refuses a person who worked the shift', async () => {
      const { shiftId, personId } = await cancelled(300);
      const [before] = await rowsOn(shiftId);
      const assign = async () =>
        request(app)
          .post('/api/v1/assignments')
          .set('Cookie', await authCookie())
          .send({ shiftId, userId: personId, notes: 'back again' });

      const res = await assign();
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ id: before.id, status: 'pending', notes: 'back again' });

      await admin.query(`UPDATE shift_assignments SET status = 'completed' WHERE shift_id = ?`, [shiftId]);
      expect((await assign()).status).toBe(409);
      expect(await rowsOn(shiftId)).toMatchObject([{ id: before.id, status: 'completed' }]);
    });

    it('by generation fills the place again', async () => {
      const { id, shiftId, personId } = await cancelled(310);

      const result = await generate(id);

      expect(result.assignmentsCreated).toBe(1);
      expect(result).toMatchObject({ coveragePercentage: 100 });
      expect(await rowsOn(shiftId)).toMatchObject([{ user_id: personId, status: 'pending', is_pinned: 0 }]);
    });
  });

  it('gives no one 0 h of rest from a night shift into a morning they already hold on the draft', async () => {
    // The morning is held by A; B cannot work the night. Blind to A's
    // morning, the optimum covers both shifts with A on the night and B on
    // the morning — A then has no rest at all, and the morning two people.
    const dept = await department();
    const a = await person(dept.id);
    const b = await person(dept.id);
    const id = await draft(dept.id, 120, 121);
    await shift(id, dept.id, 120, '23:00:00', '07:00:00');
    const morning = await shift(id, dept.id, 121, '07:00:00', '15:00:00');
    await hold(morning, a);
    await admin.query(
      `INSERT INTO user_unavailability (user_id, start_date, end_date)
       VALUES (?, CURDATE() + INTERVAL 120 DAY, CURDATE() + INTERVAL 120 DAY)`,
      [b]
    );

    const result = await generate(id);

    expectOptimum(result);
    expect(await complianceViolations(id)).toEqual([]);
    expect(result.assignmentsCreated).toBe(0);
  });

  it('gives a person away in the morning the evening shift of the day, not the morning one', async () => {
    const dept = await department();
    const a = await person(dept.id);
    const id = await draft(dept.id, 125, 125);
    await shift(id, dept.id, 125, '07:00:00', '11:00:00');
    const evening = await shift(id, dept.id, 125, '18:00:00', '22:00:00');
    await admin.query(
      `INSERT INTO user_unavailability (user_id, start_date, end_date, start_time, end_time)
       VALUES (?, CURDATE() + INTERVAL 125 DAY, CURDATE() + INTERVAL 125 DAY, '08:00:00', '12:00:00')`,
      [a]
    );

    expectOptimum(await generate(id));

    const [held] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT sa.shift_id FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id
        WHERE s.schedule_id = ? AND sa.status IN ('pending', 'confirmed')`,
      [id]
    );
    expect(held.map((row) => row.shift_id)).toEqual([evening]);
  });

  it('keeps the weekly hours under the cap, counting the hours already held on the draft', async () => {
    const dept = await department();
    const a = await person(dept.id);
    await contract(a, { max_hours_per_week: 16 });
    const id = await draft(dept.id, 130, 136);
    const first = await shift(id, dept.id, 130, '09:00:00', '17:00:00');
    await shift(id, dept.id, 132, '09:00:00', '17:00:00');
    await shift(id, dept.id, 134, '09:00:00', '17:00:00');
    await hold(first, a);

    const result = await generate(id);

    expectOptimum(result);
    expect(await complianceViolations(id)).toEqual([]);
    expect(result.assignmentsCreated).toBe(1);
  });

  it('keeps consecutive days under the cap, counting the days already held on the draft', async () => {
    const dept = await department();
    const a = await person(dept.id);
    await contract(a, { max_consecutive_days: 2 });
    const id = await draft(dept.id, 140, 142);
    const first = await shift(id, dept.id, 140, '09:00:00', '17:00:00');
    await shift(id, dept.id, 141, '09:00:00', '17:00:00');
    await shift(id, dept.id, 142, '09:00:00', '17:00:00');
    await hold(first, a);

    const result = await generate(id);

    expectOptimum(result);
    expect(await complianceViolations(id)).toEqual([]);
    expect(result.assignmentsCreated).toBe(1);
  });

  it("gives a loaned person their rest against the home unit's draft", async () => {
    // A belongs to the home unit, whose draft has them 15:00-23:00; the
    // borrowing unit's draft offers 07:00 the next morning — 8 h later,
    // under an 11 h contract. Both are drafts, planned at the same time.
    const home = await department(true);
    const borrower = await department(true);
    const a = await person(home.id);
    await contract(a, { min_hours_between_shifts: 11 });
    await admin.query(
      `INSERT INTO employee_loans (user_id, from_org_unit_id, to_org_unit_id, start_date, end_date, status)
       VALUES (?, ?, ?, CURDATE() + INTERVAL 150 DAY, CURDATE() + INTERVAL 151 DAY, 'approved')`,
      [a, home.orgUnitId, borrower.orgUnitId]
    );
    const homeSchedule = await draft(home.id, 150, 156);
    await hold(await shift(homeSchedule, home.id, 150, '15:00:00', '23:00:00'), a);
    const id = await draft(borrower.id, 150, 156);
    await shift(id, borrower.id, 151, '07:00:00', '15:00:00');

    const result = await generate(id);

    expectOptimum(result);
    expect(await complianceViolations(id)).toEqual([]);
    expect(result.assignmentsCreated).toBe(0);
  });

  it('places a borrowed person only on the days of the loan, but a member on any day (#1196)', async () => {
    const home = await department(true);
    const borrower = await department(true);
    const borrowed = await person(home.id);
    const lend = (personId: number) =>
      admin.query(
        `INSERT INTO employee_loans (user_id, from_org_unit_id, to_org_unit_id, start_date, end_date, status)
         VALUES (?, ?, ?, CURDATE() + INTERVAL 181 DAY, CURDATE() + INTERVAL 181 DAY, 'approved')`,
        [personId, home.orgUnitId, borrower.orgUnitId]
      );
    await lend(borrowed);
    const id = await draft(borrower.id, 180, 182);
    for (const day of [180, 181, 182]) await shift(id, borrower.id, day, '09:00:00', '17:00:00');

    const result = await generate(id);

    expectOptimum(result);
    const placed = async () => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT sa.user_id AS userId, DATEDIFF(s.date, CURDATE()) AS day
           FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id
          WHERE s.schedule_id = ? ORDER BY s.date`,
        [id]
      );
      return rows;
    };
    expect(await placed()).toEqual([{ userId: borrowed, day: 181 }]);

    const member = await person(borrower.id);
    await lend(member);
    await generate(id);
    expect(await placed()).toEqual([
      { userId: member, day: 180 },
      { userId: borrowed, day: 181 },
      { userId: member, day: 182 },
    ]);
  });

  /**
   * Archiving accepts drafts, so an archived schedule of the same department
   * is a period that happened only if it was ever published. A discarded
   * draft must not constrain the generation that replaced it; a published
   * period must. (ComplianceEngine counts both — the one documented
   * difference — so these cases are judged on the result, not re-checked.)
   */
  it.each([
    ['a discarded draft does not', null, 1],
    ['a period that was published does', 'CURDATE()', 0],
  ])('archived on the same department: %s constrain the next generation', async (_label, publishedAt, created) => {
    const dept = await department();
    const a = await person(dept.id);
    await contract(a, { min_hours_between_shifts: 11 });
    const archived = await draft(dept.id, 160, 160);
    await hold(await shift(archived, dept.id, 160, '15:00:00', '23:00:00'), a);
    await admin.query(
      `UPDATE schedules SET status = 'archived', published_at = ${publishedAt ?? 'NULL'} WHERE id = ?`,
      [archived]
    );
    const id = await draft(dept.id, 161, 167);
    await shift(id, dept.id, 161, '07:00:00', '15:00:00');

    const result = await generate(id);

    expectOptimum(result);
    expect(result.assignmentsCreated).toBe(created);
  });

  it('runs one generation per schedule at a time and answers 409 to the second', async () => {
    // Enough to keep the first solve busy while the second request arrives.
    const dept = await department();
    for (let i = 0; i < 4; i++) await person(dept.id);
    const id = await draft(dept.id, 170, 176);
    for (let day = 170; day <= 176; day++) {
      for (const [start, end] of [
        ['07:00:00', '15:00:00'],
        ['15:00:00', '23:00:00'],
        ['23:00:00', '07:00:00'],
      ]) {
        await shift(id, dept.id, day, start, end);
      }
    }
    const cookie = await authCookie();
    const fire = () => request(app).post(`/api/v1/schedules/${id}/generate`).set('Cookie', cookie).send({});

    const responses = await Promise.all([fire(), fire()]);

    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(responses.find((r) => r.status === 409)!.body.error.code).toBe('CONFLICT');
    expect(await complianceViolations(id)).toEqual([]);
  });

  it('refuses a shift longer than the daily hours of the contract, by hand and by generation (#1202)', async () => {
    const dept = await department();
    const a = await person(dept.id);
    await contract(a, { max_hours_per_day: 8 });
    const id = await draft(dept.id, 340, 341);
    const long = await shift(id, dept.id, 340, '08:00:00', '20:00:00');
    const allowed = await shift(id, dept.id, 341, '09:00:00', '17:00:00');
    const cookie = await authCookie();
    const assign = (shiftId: number) =>
      request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId, userId: a });

    const refused = await assign(long);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/12h .* maximum of 8h a day/);

    expect((await assign(allowed)).status).toBe(201);
    expect((await generate(id)).assignmentsCreated).toBe(0);
  });

  it('says in the picker why a person cannot take the shift, as the assignment would (#1269)', async () => {
    const dept = await department();
    const [busy, first, second, absent] = [
      await person(dept.id), await person(dept.id), await person(dept.id), await person(dept.id),
    ];
    await contract(busy, { max_hours_per_week: 8 });
    const id = await draft(dept.id, 360, 361);
    await hold(await shift(id, dept.id, 360, '09:00:00', '17:00:00'), busy);
    const open = await shift(id, dept.id, 361, '09:00:00', '17:00:00');
    await admin.query(
      `INSERT INTO user_unavailability (user_id, start_date, end_date) SELECT ?, date, date FROM shifts WHERE id = ?`,
      [absent, open]
    );
    const cookie = await authCookie();
    const picker = async (): Promise<Array<[number, string | null]>> => {
      const res = await request(app).get(`/api/v1/assignments/shift/${open}/available-employees`).set('Cookie', cookie);
      expect(res.status).toBe(200);
      return res.body.data.map((p: { userId: number; unavailableReason: string | null }) => [p.userId, p.unavailableReason]);
    };
    const assign = (who: number) =>
      request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId: open, userId: who });

    // One place, and both people who fit are offered for it.
    const listed = await picker();
    expect(listed).toEqual([
      [first, null],
      [second, null],
      [busy, expect.stringMatching(/exceeding the maximum of 8h/)],
      [absent, 'they are absent at that time'],
    ]);
    for (const [who, reason] of listed.slice(2)) {
      const refused = await assign(who);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toContain(reason);
    }

    expect((await assign(first)).status).toBe(201);
    const full = 'it is already at maximum capacity';
    expect(await picker()).toEqual([[busy, full], [second, full], [absent, full]]);
  });

  it('shows on the open board only the offers a person can take for a shift of theirs (#1257)', async () => {
    const { ShiftSwapOfferService } =
      require('../../services/ShiftSwapOfferService') as typeof import('../../services/ShiftSwapOfferService');
    const { ShiftSwapService } = require('../../services/ShiftSwapService') as typeof import('../../services/ShiftSwapService');
    const { database } = require('../../config/database');
    const insert = async (sql: string, params: unknown[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const dept = await department(true);
    const [owner, me] = [await person(dept.id), await person(dept.id)];
    const id = await draft(dept.id, 370, 385);
    const offered = async (day: number): Promise<number> => {
      const on = await shift(id, dept.id, day, '09:00:00', '17:00:00');
      await hold(on, owner);
      await admin.query(
        `INSERT INTO shift_swap_offers (assignment_id, user_id, status)
         SELECT id, user_id, 'open' FROM shift_assignments WHERE shift_id = ?`,
        [on]
      );
      return on;
    };

    const free = await offered(370);
    const swappable = await offered(373);
    await hold(await shift(id, dept.id, 373, '10:00:00', '18:00:00'), me);
    // Giving one of the two back still leaves the other.
    const clashing = await offered(376);
    await hold(await shift(id, dept.id, 376, '08:00:00', '11:00:00'), me);
    await hold(await shift(id, dept.id, 376, '14:00:00', '18:00:00'), me);
    const away = await offered(379);
    await admin.query(
      `INSERT INTO user_unavailability (user_id, start_date, end_date) SELECT ?, date, date FROM shifts WHERE id = ?`,
      [me, away]
    );
    const skilled = await offered(382);
    const skill = await insert('INSERT INTO skills (name, is_active) VALUES (?, 1)', [`board-${tag()}`]);
    await insert('INSERT INTO shift_skills (shift_id, skill_id) VALUES (?, ?)', [skilled, skill]);
    await publish(id);

    const pool = database.getPool();
    const offers = new ShiftSwapOfferService(pool, new ShiftSwapService(pool));
    const board = async (): Promise<number[]> =>
      (await offers.listOpenOffers(me, [dept.orgUnitId!])).map((offer) => offer.shiftId);
    expect(await board()).toEqual([free, swappable]);

    await admin.query('DELETE FROM user_unavailability WHERE user_id = ?', [me]);
    await insert('INSERT INTO user_skills (user_id, skill_id) VALUES (?, ?)', [me, skill]);
    expect(await board()).toEqual([free, swappable, away, skilled]);
    expect((await offers.listOpenOffers(owner, [], true)).map((offer) => offer.shiftId)).toEqual([
      free, swappable, clashing, away, skilled,
    ]);
  });

  it('offers for a swap only the exchanges both people can make (#1349)', async () => {
    const { SwapCandidateService } =
      require('../../services/SwapCandidateService') as typeof import('../../services/SwapCandidateService');
    const { database } = require('../../config/database');
    const insert = async (sql: string, params: unknown[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const dept = await department(true);
    const me = await person(dept.id);
    const id = await draft(dept.id, 20, 35);
    const held = async (day: number, who: number, start = '09:00:00', end = '17:00:00') => {
      const on = await shift(id, dept.id, day, start, end);
      const [row] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
        [on, who]
      );
      return { on, assignment: row.insertId };
    };
    const away = (who: number, on: number) =>
      insert(
        `INSERT INTO user_unavailability (user_id, start_date, end_date) SELECT ?, date, date FROM shifts WHERE id = ?`,
        [who, on]
      );
    const needing = async (on: number) =>
      insert('INSERT INTO shift_skills (shift_id, skill_id) VALUES (?, ?)', [
        on,
        await insert('INSERT INTO skills (name, is_active) VALUES (?, 1)', [`swap-${tag()}`]),
      ]);

    const mine = await held(20, me, '22:00:00', '06:00:00');
    // Each overlaps only the shift the other person gives back.
    const sameNight = await held(20, await person(dept.id), '23:00:00', '07:00:00');
    const free = await held(23, await person(dept.id));

    // I already work at that time.
    await held(24, me, '16:00:00', '20:00:00');
    await held(24, await person(dept.id));
    // They work the morning my night shift ends: only that morning can go.
    const busy = await person(dept.id);
    const morning = await held(21, busy, '05:00:00', '11:00:00');
    await held(25, busy);
    // An absence and a missing skill, on either side.
    await away(me, (await held(26, await person(dept.id))).on);
    const absent = await person(dept.id);
    await held(27, absent);
    await away(absent, mine.on);
    await needing((await held(28, await person(dept.id))).on);
    await publish(id);

    const candidates = async () => {
      const found = await new SwapCandidateService(database.getPool()).forAssignment(mine.assignment, me, [dept.orgUnitId!]);
      return found.candidates.map((c) => c.assignmentId);
    };
    expect(await candidates()).toEqual([sameNight.assignment, morning.assignment, free.assignment]);

    await needing(mine.on);
    expect(await candidates()).toEqual([]);
  });

  it('holds every way of giving a shift to the skill policy, until an exception is approved (#1204)', async () => {
    const { findUnplaceable } = require('../../services/placement') as typeof import('../../services/placement');
    const { AssignmentValidator } =
      require('../../services/AssignmentValidator') as typeof import('../../services/AssignmentValidator');
    const { database } = require('../../config/database');
    const insert = async (sql: string, params: unknown[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const dept = await department(true);
    const a = await person(dept.id);
    const qualified = await person(dept.id);
    const outsider = await person(dept.id);
    const id = await draft(dept.id, 350, 350);
    const day = await shift(id, dept.id, 350, '09:00:00', '17:00:00');
    const skill = await insert('INSERT INTO skills (name, is_active) VALUES (?, 1)', [`policy-${tag()}`]);
    await insert('INSERT INTO user_skills (user_id, skill_id) VALUES (?, ?)', [qualified, skill]);
    await insert('INSERT INTO user_org_units (user_id, org_unit_id) VALUES (?, ?)', [a, dept.orgUnitId]);
    const policy = (scope: string, scopeId: number) =>
      insert(
        `INSERT INTO policies (scope_type, scope_id, policy_key, policy_value, imposed_by_user_id)
         VALUES (?, ?, 'skill_required', ?, ?)`,
        [scope, scopeId, JSON.stringify({ skillIds: [skill] }), userId]
      );
    // What a swap is offered on, and the check every writer makes, must agree.
    const canTake = async (who: number) => {
      const able = await new AssignmentValidator(database.getPool()).canTake(who, day);
      const refusals = await findUnplaceable(database.getPool(), [{ userId: who, shiftId: day }]);
      expect(refusals.flatMap((r) => r.violations.map((v) => v.code))).toEqual(able ? [] : ['SKILL_POLICY']);
      return able;
    };

    expect(await canTake(a)).toBe(true);
    const unitPolicy = await policy('org_unit', dept.orgUnitId!);
    expect([await canTake(a), await canTake(qualified), await canTake(outsider)]).toEqual([false, true, true]);
    const schedulePolicy = await policy('schedule', id);
    expect([await canTake(a), await canTake(qualified), await canTake(outsider)]).toEqual([false, true, false]);

    await admin.query('UPDATE users SET is_active = 0 WHERE id = ?', [qualified]);
    const cookie = await authCookie();
    const assign = () =>
      request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId: day, userId: a });
    const refused = await assign();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('POLICY_SKILL_REQUIRED');
    expect((await generate(id)).assignmentsCreated).toBe(0);
    const offered = async () =>
      (
        await request(app).get(`/api/v1/assignments/shift/${day}/available-employees`).set('Cookie', cookie)
      ).body.data.filter((p: { unavailableReason: string | null }) => p.unavailableReason === null);
    expect(await offered()).toEqual([]);

    for (const waived of [unitPolicy, schedulePolicy]) {
      await insert(
        `INSERT INTO policy_exception_requests (policy_id, target_type, target_id, user_id, status, requested_by_user_id)
         VALUES (?, 'shift_assignment', ?, ?, 'approved', ?)`,
        [waived, day, a, userId]
      );
    }
    expect([await canTake(a), await canTake(outsider)]).toEqual([true, false]);
    expect((await offered()).map((p: { userId: number }) => p.userId)).toEqual([a]);
    expect((await generate(id)).assignmentsCreated).toBe(1);
  });

  it('counts a skill only on the days it is valid, whichever way the shift is given (#1057)', async () => {
    const { findUnplaceable } = require('../../services/placement') as typeof import('../../services/placement');
    const { AssignmentValidator } =
      require('../../services/AssignmentValidator') as typeof import('../../services/AssignmentValidator');
    const { database } = require('../../config/database');
    const insert = async (sql: string, params: unknown[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const dept = await department();
    const a = await person(dept.id);
    const id = await draft(dept.id, 351, 352);
    const lastValid = await shift(id, dept.id, 351, '09:00:00', '17:00:00');
    const lapsed = await shift(id, dept.id, 352, '09:00:00', '17:00:00');
    const skill = await insert('INSERT INTO skills (name, is_active) VALUES (?, 1)', [`lapsing-${tag()}`]);
    await admin.query('INSERT INTO shift_skills (shift_id, skill_id) VALUES (?, ?), (?, ?)', [
      lastValid, skill, lapsed, skill,
    ]);
    const [days] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT DATE_FORMAT(date, '%Y-%m-%d') AS day FROM shifts WHERE id IN (?, ?) ORDER BY date",
      [lastValid, lapsed]
    );
    const cookie = await authCookie();
    const holdSkill = (validFrom: string | null, validUntil: string | null) =>
      request(app)
        .post(`/api/v1/employees/${a}/skills`)
        .set('Cookie', cookie)
        .send({ skillId: skill, proficiencyLevel: 3, validFrom, validUntil });
    const canTake = () =>
      Promise.all(
        [lastValid, lapsed].map(async (day) => {
          const able = await new AssignmentValidator(database.getPool()).canTake(a, day);
          const refusals = await findUnplaceable(database.getPool(), [{ userId: a, shiftId: day }]);
          expect(refusals.flatMap((r) => r.violations.map((v) => v.code))).toEqual(able ? [] : ['MISSING_SKILL']);
          return able;
        })
      );
    const offered = async (day: number) =>
      (
        await request(app).get(`/api/v1/assignments/shift/${day}/available-employees`).set('Cookie', cookie)
      ).body.data
        .filter((p: { unavailableReason: string | null }) => p.unavailableReason === null)
        .map((p: { userId: number }) => p.userId);

    expect((await holdSkill(days[1].day, days[0].day)).status).toBe(400);
    expect((await holdSkill(days[1].day, null)).status).toBeLessThan(300);
    expect(await canTake()).toEqual([false, true]);

    expect((await holdSkill(null, days[0].day)).status).toBeLessThan(300);
    const held = await request(app).get(`/api/v1/employees/${a}/skills`).set('Cookie', cookie);
    expect(held.body.data).toEqual([expect.objectContaining({ validFrom: null, validUntil: days[0].day })]);
    expect(await canTake()).toEqual([true, false]);
    expect([await offered(lastValid), await offered(lapsed)]).toEqual([[a], []]);
    const refused = await request(app)
      .post('/api/v1/assignments')
      .set('Cookie', cookie)
      .send({ shiftId: lapsed, userId: a });
    expect(refused.status).toBe(409);
    expect((await generate(id)).assignmentsCreated).toBe(1);
    const [given] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT shift_id FROM shift_assignments WHERE user_id = ?',
      [a]
    );
    expect(given).toEqual([{ shift_id: lastValid }]);
  });

  it('lists who is on a shift that starts after their skill ends, until it is renewed (#1231)', async () => {
    const insert = async (sql: string, params: unknown[]): Promise<number> =>
      (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
    const dept = await department();
    const a = await person(dept.id);
    const id = await draft(dept.id, 353, 354);
    const first = await shift(id, dept.id, 353, '09:00:00', '17:00:00');
    const second = await shift(id, dept.id, 354, '09:00:00', '17:00:00');
    const skill = await insert('INSERT INTO skills (name, is_active) VALUES (?, 1)', [`ending-${tag()}`]);
    await insert('INSERT INTO shift_skills (shift_id, skill_id) VALUES (?, ?), (?, ?)', [first, skill, second, skill]);
    const [[{ lastDay }]] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT DATE_FORMAT(date, '%Y-%m-%d') AS lastDay FROM shifts WHERE id = ?",
      [first]
    );
    const cookie = await authCookie();
    const holdUntil = async (validUntil: string | null) =>
      expect(
        (
          await request(app)
            .post(`/api/v1/employees/${a}/skills`)
            .set('Cookie', cookie)
            .send({ skillId: skill, proficiencyLevel: 3, validFrom: null, validUntil })
        ).status
      ).toBeLessThan(300);
    const listed = async () => {
      const res = await request(app)
        .get(`/api/v1/assignments?scheduleId=${id}&lacksSkill=true&page=1`)
        .set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body.meta.total).toBe(res.body.data.length);
      return res.body.data.map((row: { shiftId: number; userId: number }) => [row.shiftId, row.userId]);
    };

    await holdUntil(null);
    for (const shiftId of [first, second]) {
      const given = await request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId, userId: a });
      expect(given.status).toBe(201);
    }
    expect(await listed()).toEqual([]);

    await holdUntil(lastDay);
    expect(await listed()).toEqual([[second, a]]);

    await holdUntil(null);
    expect(await listed()).toEqual([]);

    // A policy that came after the assignment bars them the same way.
    const other = await insert('INSERT INTO skills (name, is_active) VALUES (?, 1)', [`later-${tag()}`]);
    await insert(
      `INSERT INTO policies (scope_type, scope_id, policy_key, policy_value, imposed_by_user_id)
       VALUES ('schedule', ?, 'skill_required', ?, ?)`,
      [id, JSON.stringify({ skillIds: [other] }), userId]
    );
    expect(await listed()).toEqual([[first, a], [second, a]]);

    await admin.query("UPDATE shift_assignments SET status = 'completed' WHERE shift_id = ?", [first]);
    await admin.query("UPDATE shift_assignments SET status = 'cancelled' WHERE shift_id = ?", [second]);
    expect(await listed()).toEqual([]);
  });

  it('warns a person once before a skill expires, and again after a renewal (#1057)', async () => {
    const { warnOfExpiringSkillsOnce } =
      require('../../services/SkillExpiryWorker') as typeof import('../../services/SkillExpiryWorker');
    const { database } = require('../../config/database');
    const a = await person((await department()).id);
    const [skill] = await admin.query<mysql.ResultSetHeader>(
      'INSERT INTO skills (name, is_active) VALUES (?, 1)',
      [`expiring-${tag()}`]
    );
    await admin.query('INSERT INTO user_skills (user_id, skill_id) VALUES (?, ?)', [a, skill.insertId]);
    const noticesWhenExpiringIn = async (days: number): Promise<number> => {
      await admin.query(
        'UPDATE user_skills SET valid_until = DATE_ADD(CURDATE(), INTERVAL ? DAY) WHERE user_id = ?',
        [days, a]
      );
      // Two replicas at once, then a later run.
      await Promise.all([warnOfExpiringSkillsOnce(database.getPool()), warnOfExpiringSkillsOnce(database.getPool())]);
      await warnOfExpiringSkillsOnce(database.getPool());
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        "SELECT id FROM notifications WHERE user_id = ? AND type = 'skill.expiring'",
        [a]
      );
      return rows.length;
    };

    expect(await noticesWhenExpiringIn(31)).toBe(0);
    expect(await noticesWhenExpiringIn(-1)).toBe(0);
    expect(await noticesWhenExpiringIn(10)).toBe(1);
    expect(await noticesWhenExpiringIn(30)).toBe(2);
  });

  it('names who gets fewer days off than their contract asks for, until the schedule is changed (#1039)', async () => {
    const dept = await department();
    const a = await person(dept.id);
    await contract(a, { min_consecutive_days_off: 2, min_days_off_per_period: 2 });
    const id = await draft(dept.id, 340, 346);
    const week: number[] = [];
    for (let day = 340; day <= 346; day++) {
      week.push(await shift(id, dept.id, day, '08:00:00', '16:00:00'));
      await hold(week[week.length - 1], a);
    }
    const cookie = await authCookie();
    const breaches = async () => {
      const res = await request(app).get(`/api/v1/schedules/${id}/soft-rule-breaches`).set('Cookie', cookie);
      expect(res.status).toBe(200);
      return res.body.data;
    };
    const [[{ firstDay }]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT DATE_FORMAT(CURDATE() + INTERVAL 340 DAY, '%Y-%m-%d') AS firstDay`
    );

    const who = { userId: a, userName: 'Compliance Checked', required: 2, actual: 0 };
    expect(await breaches()).toEqual([
      { rule: 'consecutiveDaysOff', date: firstDay, ...who },
      { rule: 'daysOff', date: null, ...who },
    ]);

    await admin.query(`DELETE FROM shift_assignments WHERE shift_id IN (?)`, [week.slice(5)]);
    expect(await breaches()).toEqual([]);
  });

  it('names who is below the minimum weekly hours of their contract, work elsewhere included (#1233)', async () => {
    const dept = await department();
    const elsewhere = await department();
    const [a, idle] = [await person(dept.id), await person(dept.id)];
    await contract(a, { min_hours_per_week: 24 });
    await contract(idle, { min_hours_per_week: 10 });
    // Thirteen days hold exactly one week from Monday to Sunday, whatever day today is.
    const id = await draft(dept.id, 400, 412);
    const other = await draft(elsewhere.id, 400, 412);
    const [[{ monday, date }]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT m.monday, DATE_FORMAT(CURDATE() + INTERVAL m.monday DAY, '%Y-%m-%d') AS date
         FROM (SELECT 400 + (7 - WEEKDAY(CURDATE() + INTERVAL 400 DAY)) % 7 AS monday) m`
    );
    await hold(await shift(id, dept.id, monday, '08:00:00', '16:00:00'), a);
    await hold(await shift(other, elsewhere.id, monday + 2, '08:00:00', '16:00:00'), a);
    const open = await shift(id, dept.id, monday + 4, '08:00:00', '16:00:00');
    const cookie = await authCookie();
    const breaches = async () => {
      const res = await request(app).get(`/api/v1/schedules/${id}/soft-rule-breaches`).set('Cookie', cookie);
      expect(res.status).toBe(200);
      return res.body.data.sort((x: { userId: number }, y: { userId: number }) => x.userId - y.userId);
    };

    const line = { rule: 'weeklyHours', userName: 'Compliance Checked', date };
    const idleLine = { ...line, userId: idle, required: 10, actual: 0 };
    expect(await breaches()).toEqual([{ ...line, userId: a, required: 24, actual: 16 }, idleLine]);
    await hold(open, a);
    expect(await breaches()).toEqual([idleLine]);
  });

  it('keeps the pairing rules made through the API, and is free again without them', async () => {
    const dept = await department();
    const a = await person(dept.id);
    const b = await person(dept.id);
    const cookie = await authCookie();
    const addRule = async (kind: 'apart' | 'requires'): Promise<number> => {
      const res = await request(app)
        .post('/api/v1/employee-pairings')
        .set('Cookie', cookie)
        .send({ userId: a, otherUserId: b, kind });
      expect(res.status).toBe(201);
      return res.body.data.id;
    };
    const dropRule = async (id: number) =>
      expect((await request(app).delete(`/api/v1/employee-pairings/${id}`).set('Cookie', cookie)).status).toBe(200);
    /** Who a new one-shift schedule with this many places gives them to. */
    const assigned = async (day: number, places: number): Promise<number[]> => {
      const id = await draft(dept.id, day, day);
      const onShift = await shift(id, dept.id, day, '09:00:00', '17:00:00');
      await admin.query('UPDATE shifts SET min_staff = ?, max_staff = ? WHERE id = ?', [places, places, onShift]);
      await generate(id);
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT user_id FROM shift_assignments WHERE shift_id = ? AND status = 'pending' ORDER BY user_id`,
        [onShift]
      );
      return rows.map((r) => r.user_id as number);
    };

    expect(await assigned(340, 2)).toEqual([a, b]);

    const apart = await addRule('apart');
    expect(await assigned(350, 2)).toHaveLength(1);
    await dropRule(apart);

    const requires = await addRule('requires');
    expect(await assigned(360, 1)).toEqual([b]);
    await dropRule(requires);

    expect(await assigned(370, 2)).toEqual([a, b]);
  });

  it('refuses a shift that an absence of some hours overlaps, and allows one after it (#1055)', async () => {
    const dept = await department();
    const a = await person(dept.id);
    const id = await draft(dept.id, 380, 380);
    const morning = await shift(id, dept.id, 380, '06:00:00', '11:00:00');
    const evening = await shift(id, dept.id, 380, '14:00:00', '20:00:00');
    await admin.query(
      `INSERT INTO user_unavailability (user_id, start_date, end_date, start_time, end_time)
       SELECT ?, date, date, '08:00:00', '12:00:00' FROM shifts WHERE id = ?`,
      [a, morning]
    );
    const cookie = await authCookie();
    const assign = (shiftId: number) =>
      request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId, userId: a });

    const refused = await assign(morning);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/absent/);
    expect((await assign(evening)).status).toBe(201);
  });

  describe('completed shifts still count (#1062)', () => {
    it('toward the weekly limit of the next one, and for their seat', async () => {
      const dept = await department();
      const a = await person(dept.id);
      await contract(a, { max_hours_per_week: 32 });
      const id = await draft(dept.id, 320, 324);
      const worked: number[] = [];
      for (let day = 320; day < 324; day++) {
        worked.push(await shift(id, dept.id, day, '09:00:00', '17:00:00'));
        await hold(worked[worked.length - 1], a, 'completed');
      }
      const fifth = await shift(id, dept.id, 324, '09:00:00', '17:00:00');
      const cookie = await authCookie();
      const assign = (shiftId: number, person: number) =>
        request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId, userId: person });

      await assign(fifth, a);
      const [refused] = await admin.query<mysql.RowDataPacket[]>(
        'SELECT code FROM compliance_violations WHERE user_id = ?',
        [a]
      );
      expect(refused.map((r) => r.code)).toEqual(['MAX_WEEKLY_HOURS']);
      expect((await generate(id)).assignmentsCreated).toBe(0);

      const seatTaken = await assign(worked[0], await person(dept.id));
      expect(seatTaken.status).toBe(409);
      expect(seatTaken.body.error.message).toMatch(/maximum capacity/);
    });

    it('when a published schedule is planned again', async () => {
      const dept = await department();
      const a = await person(dept.id);
      await contract(a, { min_hours_between_shifts: 11 });
      const id = await draft(dept.id, 330, 331);
      await hold(await shift(id, dept.id, 330, '15:00:00', '23:00:00'), a, 'completed');
      await shift(id, dept.id, 331, '07:00:00', '15:00:00');
      await publish(id);

      expect(await generate(id)).toMatchObject({ status: 'PROPOSED', proposedAssignments: 0, brokenCommitments: [] });
    });

    it('and give one figure in the dashboard and both reports, without the pending ones', async () => {
      const cookie = await authCookie();
      const get = async (path: string) => {
        const res = await request(app).get(`/api/v1${path}`).set('Cookie', cookie);
        expect(res.status).toBe(200);
        return res.body.data;
      };
      const before = (await get('/dashboard/stats')).monthlyHours;

      const dept = await department();
      const id = await draft(dept.id, 0, 0);
      // Only the one confirmed has a rate; the pending one is not counted as missing it either.
      for (const [status, rate] of [['pending', 0], ['confirmed', 10], ['completed', 0]] as const) {
        const userId = await person(dept.id);
        await admin.query('UPDATE users SET hourly_rate = ? WHERE id = ?', [rate, userId]);
        await hold(await shift(id, dept.id, 0, '09:00:00', '17:00:00'), userId, status);
      }
      await publish(id);

      const [[{ today }]] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today`
      );
      const range = `startDate=${today}&endDate=${today}`;
      const people: Array<{ hours: number }> = await get(`/reports/hours-worked?${range}&departmentId=${dept.id}`);
      const departments: Array<{ departmentId: number }> = await get(`/reports/cost-by-department?${range}`);
      expect(people.map((p) => p.hours)).toEqual([8, 8]);
      expect(departments.find((d) => d.departmentId === dept.id)).toMatchObject({ hours: 16, cost: 80, withoutRate: 1 });
      expect((await get('/dashboard/stats')).monthlyHours - before).toBe(16);
    });
  });
});

describe('password links (#732)', () => {
  const PASSWORD = 'itest-link-1';
  const NEW_PASSWORD = 'itest-link-2';
  const LINK = /\/set-password#token=([0-9a-f]{64})/;
  const { config } = require('../../config') as typeof import('../../config');
  const noEmail = config.email.auth;
  const sendMail = jest.fn();

  beforeEach(() => {
    const nodemailer = require('nodemailer') as typeof import('nodemailer');
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as never);
  });
  afterEach(() => {
    config.email.auth = noEmail;
  });
  afterAll(() => {
    (require('../../services/MailerService') as typeof import('../../services/MailerService')).resetTransporter();
  });

  const enableEmail = (): void => {
    config.email.auth = { user: 'itest', pass: 'itest' };
  };
  const newEmail = (): string => `link-${Date.now()}${process.hrtime()[1]}@example.com`;
  const tokenIn = (text: string): string => text.match(LINK)![1];
  const requestReset = (email: string) => request(app).post('/api/v1/auth/password-reset/request').send({ email });
  const confirm = (token: string, password = NEW_PASSWORD) =>
    request(app).post('/api/v1/auth/password-reset/confirm').send({ token, password });
  const login = (email: string, password: string) => request(app).post('/api/v1/auth/login').send({ email, password });

  const makeUser = async (active = true): Promise<{ id: number; email: string }> => {
    const email = newEmail();
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Link', 'User', ?)`,
      [email, await bcrypt.hash(PASSWORD, 4), active]
    );
    return { id: res.insertId, email };
  };

  /** Creates an account by invitation; without email the answer carries the link. */
  const invite = async (): Promise<{ id: number; email: string; invitationLink: string | null }> => {
    const res = await request(app).post('/api/v1/users').set('Cookie', await authCookie())
      .send({ email: newEmail(), firstName: 'Link', lastName: 'User', orgUnitId, sendInvitation: true });
    expect(res.status).toBe(201);
    return res.body.data;
  };
  const sendLink = async (id: number) =>
    request(app).post(`/api/v1/users/${id}/password-link`).set('Cookie', await authCookie());

  const outbox = async (email: string): Promise<mysql.RowDataPacket[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT * FROM email_outbox WHERE recipient_email = ?', [email]);
    return rows;
  };
  /** A reset request answers before it does the work, so its row appears a moment later. */
  const untilQueued = async (email: string): Promise<mysql.RowDataPacket[]> => {
    for (let i = 0; i < 100; i++) {
      const rows = await outbox(email);
      if (rows.length > 0) return rows;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`no email queued for ${email}`);
  };
  const deliver = async (email: string): Promise<string> => {
    const { processOutboxOnce } = require('../../services/OutboxWorker') as typeof import('../../services/OutboxWorker');
    const { database } = require('../../config/database');
    await processOutboxOnce(database.getPool());
    return sendMail.mock.calls.map(([mail]) => mail).find((mail) => mail.to === email).text;
  };

  it('invites without email: the link is handed over, sets the password once, and signs in', async () => {
    const user = await invite();
    expect(user.invitationLink).toMatch(LINK);
    expect(user.invitationLink!.startsWith(config.cors.origin)).toBe(true);
    expect(await outbox(user.email)).toEqual([]);
    const token = tokenIn(user.invitationLink!);
    const [stored] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT token_hash = SHA2(?, 256) AS hashed FROM password_tokens WHERE user_id = ?',
      [token, user.id]
    );
    expect(stored).toEqual([{ hashed: 1 }]);

    const set = await confirm(token);
    expect(set.status).toBe(200);
    expectSuccessEnvelope(set.body);
    const again = await confirm(token);
    expect(again.status).toBe(400);
    expectErrorEnvelope(again.body);

    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('resets without email: an administrator hands over the link, and using it ends every session (#1211)', async () => {
    const user = await makeUser();
    const session = await login(user.email, PASSWORD);
    const cookies = (session.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');

    const answer = await sendLink(user.id);
    expect(answer.status).toBe(200);
    expect(answer.body.data.passwordLink).toMatch(LINK);
    expect((await login(user.email, PASSWORD)).status).toBe(200);

    expect((await confirm(tokenIn(answer.body.data.passwordLink))).status).toBe(200);
    expect((await request(app).get('/api/v1/auth/verify').set('Cookie', cookies)).status).toBe(401);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
    const [audit] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT action, description FROM audit_logs WHERE entity_type = 'user' AND entity_id = ? ORDER BY id`,
      [user.id]
    );
    expect(audit.map((row) => row.action)).toEqual(['user.password_link', 'auth.password_reset_completed']);
    expect(JSON.stringify(audit)).not.toContain(tokenIn(answer.body.data.passwordLink));
  });

  it('gives an administrator no link for their own or for a deactivated account', async () => {
    const [self] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM users WHERE email = ?', [ADMIN_EMAIL]);
    expect((await sendLink(self[0].id)).status).toBe(403);
    expect((await sendLink((await makeUser(false)).id)).status).toBe(409);
  });

  it('gives no link to an account its identity provider created (#1103)', async () => {
    const { database } = require('../../config/database');
    const { UserService } = require('../../services/UserService') as typeof import('../../services/UserService');
    const email = newEmail();
    const { id } = await new UserService(database.getPool()).createUser({ email, firstName: 'Sso', lastName: 'Made', orgUnitId: null });

    expect((await sendLink(id)).status).toBe(409);
    enableEmail();
    expect((await sendLink(id)).status).toBe(409);
    expect((await requestReset(email)).status).toBe(200);
    const linked = await makeUser();
    await requestReset(linked.email);
    // The second request is answered and queued after the first one.
    expect(await untilQueued(linked.email)).toHaveLength(1);
    expect(await outbox(email)).toEqual([]);
    expect((await login(email, PASSWORD)).status).toBe(401);
  });

  it('invites by email, and the response never carries the link', async () => {
    enableEmail();
    const user = await invite();
    expect(user.invitationLink).toBeNull();

    expect((await confirm(tokenIn(await deliver(user.email)))).status).toBe(200);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('resets by email: ends every session, and the token is stored nowhere', async () => {
    enableEmail();
    const user = await makeUser();
    const session = await login(user.email, PASSWORD);
    const cookies = (session.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const verify = () => request(app).get('/api/v1/auth/verify').set('Cookie', cookies);
    // Also puts the account in the auth cache, which must not keep the old session alive.
    expect((await verify()).status).toBe(200);

    expect((await requestReset(user.email)).status).toBe(200);
    expect(await untilQueued(user.email)).toMatchObject([{ body: null, password_link_user_id: user.id }]);
    const token = tokenIn(await deliver(user.email));
    expect(JSON.stringify(await outbox(user.email))).not.toContain(token);

    expect((await confirm(token)).status).toBe(200);
    const ended = await verify();
    expect(ended.status).toBe(401);
    expect(ended.body.error.code).toBe('TOKEN_REVOKED');
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', cookies)).status).toBe(401);
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('answers the same for an unknown, a deactivated and an active account, and writes only to the last', async () => {
    enableEmail();
    const unknown = newEmail();
    const inactive = await makeUser(false);
    const active = await makeUser();

    const answers = [await requestReset(unknown), await requestReset(inactive.email), await requestReset(active.email)];

    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(answers[0].text).toBe(answers[2].text);
    expect(answers[1].text).toBe(answers[2].text);
    expect(await untilQueued(active.email)).toHaveLength(1);
    expect(await outbox(unknown)).toEqual([]);
    expect(await outbox(inactive.email)).toEqual([]);
  });

  it('lets exactly one of two concurrent uses of a link through', async () => {
    const user = await invite();
    const token = tokenIn(user.invitationLink!);
    const passwords = ['itest-first-1', 'itest-second-2'];

    const answers = await Promise.all(passwords.map((password) => confirm(token, password)));

    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = answers.findIndex((r) => r.status === 200);
    expect((await login(user.email, passwords[winner])).status).toBe(200);
    expect((await login(user.email, passwords[1 - winner])).status).toBe(401);
  });

  it.each([
    ['is expired', (id: number) => admin.query('UPDATE password_tokens SET expires_at = NOW() - INTERVAL 1 DAY WHERE user_id = ?', [id])],
    ['was replaced by a newer one', (id: number) => sendLink(id)],
    ['belongs to a deactivated account', (id: number) => admin.query('UPDATE users SET is_active = 0 WHERE id = ?', [id])],
    ['was sent to an address since changed', async (id: number) =>
      request(app).put(`/api/v1/users/${id}`).set('Cookie', await authCookie()).send({ email: newEmail() })],
  ])('refuses a link that %s', async (_why, change) => {
    const user = await invite();
    await change(user.id);

    const refused = await confirm(tokenIn(user.invitationLink!));
    const garbage = await confirm('0'.repeat(64));

    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: 'VALIDATION_ERROR', message: garbage.body.error.message });
  });

  it('refuses a link older than a change of the password by its owner', async () => {
    const user = await makeUser();
    const link = (await sendLink(user.id)).body.data.passwordLink;
    const cookie = await loginCookie(user.email, PASSWORD);
    const change = await request(app).post('/api/v1/auth/password').set('Cookie', cookie)
      .send({ currentPassword: PASSWORD, newPassword: 'itest-link-3' });
    expect(change.status).toBe(200);
    expect((await confirm(tokenIn(link))).status).toBe(400);
  });

  it('keeps a link working when an edit leaves the address alone', async () => {
    const user = await invite();
    const edit = await request(app).put(`/api/v1/users/${user.id}`).set('Cookie', await authCookie())
      .send({ email: user.email, firstName: 'Renamed' });
    expect(edit.status).toBe(200);
    expect((await confirm(tokenIn(user.invitationLink!))).status).toBe(200);
  });

  describe('when the account gains a role (#1299)', () => {
    const roleId = async (name: string): Promise<number> => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM roles WHERE name = ?', [name]);
      return rows[0].id;
    };
    const edit = async (id: number, roles: string[]) =>
      request(app).put(`/api/v1/users/${id}`).set('Cookie', await authCookie()).send({ roleIds: await Promise.all(roles.map(roleId)) });
    const grant = async (id: number, body: object = {}) =>
      request(app).post(`/api/v1/roles/users/${id}`).set('Cookie', await authCookie())
        .send({ roleId: await roleId('Administrator'), ...body });
    const grantToMany = async (id: number) =>
      request(app).post('/api/v1/roles/bulk-assign').set('Cookie', await authCookie())
        .send({ roleId: await roleId('Administrator'), userIds: [id] });

    it.each([
      ['an edit of the account', (id: number) => edit(id, ['Administrator'])],
      ['a grant', (id: number) => grant(id)],
      ['a grant to several people', grantToMany],
    ])('refuses a handed-over link after %s, and a new link works', async (_how, give) => {
      const user = await invite();
      expect((await give(user.id)).status).toBeLessThan(300);

      expect((await confirm(tokenIn(user.invitationLink!))).status).toBe(400);
      expect((await login(user.email, NEW_PASSWORD)).status).toBe(401);
      expect((await confirm(tokenIn((await sendLink(user.id)).body.data.passwordLink))).status).toBe(200);
    });

    it('refuses it after an expired role is given again', async () => {
      const user = await invite();
      expect((await grant(user.id, { scopeOrgUnitId: orgUnitId })).status).toBe(201);
      await admin.query('UPDATE user_roles SET expires_at = NOW() - INTERVAL 1 HOUR WHERE user_id = ?', [user.id]);
      const link = (await sendLink(user.id)).body.data.passwordLink;

      expect((await grant(user.id, { scopeOrgUnitId: orgUnitId })).status).toBe(201);
      expect((await confirm(tokenIn(link))).status).toBe(400);
    });

    it('keeps the first link of an account created with a role, also after an edit that adds none', async () => {
      const created = await request(app).post('/api/v1/users').set('Cookie', await authCookie()).send({
        email: newEmail(), firstName: 'Link', lastName: 'User', orgUnitId, sendInvitation: true,
        roleIds: [await roleId('Manager'), await roleId('Employee')],
      });
      expect(created.status).toBe(201);
      const { id, invitationLink } = created.body.data;
      const roles = async () => (await admin.query<mysql.RowDataPacket[]>(
        'SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.name', [id]
      ))[0].map((row) => row.name);

      expect((await edit(id, ['Manager', 'Employee'])).status).toBe(200);
      expect(await roles()).toEqual(['Employee', 'Manager']);
      expect((await edit(id, ['Employee'])).status).toBe(200);
      expect(await roles()).toEqual(['Employee']);
      expect((await confirm(tokenIn(invitationLink))).status).toBe(200);
    });

    it('keeps an emailed link working', async () => {
      enableEmail();
      const user = await invite();
      const token = tokenIn(await deliver(user.email));

      expect((await grant(user.id)).status).toBe(201);
      expect((await confirm(token)).status).toBe(200);
    });
  });

  it.each([
    ['/api/v1/import/employees', (email: string) => ({ csv: `email,firstName,lastName,role\n${email},Link,User,Employee\n` })],
    ['/api/v1/directory/import-vcard', (email: string) => ({ vcf: `BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Link User\r\nEMAIL:${email}\r\nEND:VCARD\r\n` })],
  ])('POST %s invites every person it creates', async (path, file) => {
    const email = newEmail();
    const res = await request(app).post(path).set('Cookie', await authCookie()).send({ ...file(email), orgUnitId, sendInvitation: true });
    expect(res.status).toBe(200);
    expect(res.body.data.invitationLinks).toEqual([{ email, link: expect.stringMatching(LINK) }]);

    expect((await confirm(tokenIn(res.body.data.invitationLinks[0].link))).status).toBe(200);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });
});

/** Only the confirm, decline, complete, publish and archive actions change a status. */
describe('status changes (#986)', () => {
  let cookie: string;
  let manager: number;

  beforeAll(async () => {
    cookie = await authCookie();
    manager = await insertUser();
  });

  const insertUser = async (): Promise<number> => {
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Status', 'Person', 1)`,
      [`status-${Date.now()}-${Math.random()}@example.com`]
    );
    return r.insertId;
  };

  /** One person on one shift of a schedule in its own department. */
  const makeAssignment = async (schedule: string, assignment: string, date = '2046-01-01') => {
    const [dept] = await admin.query<mysql.ResultSetHeader>(
      'INSERT INTO departments (name, manager_id) VALUES (?, ?)',
      [`status-${Date.now()}-${Math.random()}`, manager]
    );
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('Status', ?, ?, ?, ?, ?)`,
      [date, date, dept.insertId, schedule, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, ?, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [sc.insertId, dept.insertId, date]
    );
    const person = await insertUser();
    const [sa] = await admin.query<mysql.ResultSetHeader>(
      'INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, ?)',
      [sh.insertId, person, assignment]
    );
    return { departmentId: dept.insertId, scheduleId: sc.insertId, shiftId: sh.insertId, assignmentId: sa.insertId, person };
  };

  const send = (method: 'post' | 'put' | 'patch' | 'delete', path: string, body: object = {}) =>
    request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body);
  const statusOf = async (table: 'schedules' | 'shift_assignments', id: number) =>
    (await admin.query<mysql.RowDataPacket[]>(`SELECT status FROM ${table} WHERE id = ?`, [id]))[0][0].status;
  const noticesOf = async (user: number) =>
    (await admin.query<mysql.RowDataPacket[]>('SELECT type, body FROM notifications WHERE user_id = ?', [user]))[0];

  it('refuses a status in an edit', async () => {
    const { scheduleId, assignmentId } = await makeAssignment('published', 'cancelled');

    expect((await send('put', `/assignments/${assignmentId}`, { status: 'completed' })).status).toBe(400);
    expect((await send('put', `/schedules/${scheduleId}`, { status: 'draft' })).status).toBe(400);

    expect(await statusOf('shift_assignments', assignmentId)).toBe('cancelled');
    expect(await statusOf('schedules', scheduleId)).toBe('published');
  });

  it('answers 409 to a change the current status does not allow', async () => {
    const { assignmentId } = await makeAssignment('published', 'cancelled');
    for (const action of ['confirm', 'decline', 'complete']) {
      expect((await send('patch', `/assignments/${assignmentId}/${action}`)).status).toBe(409);
    }
    expect(await statusOf('shift_assignments', assignmentId)).toBe('cancelled');
  });

  it('completing does not overwrite a cancellation that commits first', async () => {
    const { assignmentId } = await makeAssignment('published', 'confirmed');
    const conn = await mysql.createConnection({ ...DB, database: ITEST_DB });
    try {
      await conn.beginTransaction();
      await conn.query(`UPDATE shift_assignments SET status = 'cancelled' WHERE id = ?`, [assignmentId]);
      // Reads "confirmed", then waits for the row.
      const completing = send('patch', `/assignments/${assignmentId}/complete`).then((res) => res.status);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await conn.commit();
      expect(await completing).toBe(409);
    } finally {
      await conn.end();
    }
    expect(await statusOf('shift_assignments', assignmentId)).toBe('cancelled');
  });

  it('publishes once, and announces it once', async () => {
    const { scheduleId, person } = await makeAssignment('draft', 'pending');
    expect((await send('patch', `/schedules/${scheduleId}/publish`)).status).toBe(200);
    expect((await send('patch', `/schedules/${scheduleId}/publish`)).status).toBe(409);
    // The announcement is sent after the response.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await noticesOf(person)).map((n) => n.type)).toEqual(['schedule.published']);
  });

  it('tells who plans a published shift when it is declined (#1207)', async () => {
    const declinedOf = async (user: number) =>
      (await admin.query<mysql.RowDataPacket[]>(
        `SELECT body, link FROM notifications WHERE user_id = ? AND type = 'assignment.declined' ORDER BY id`,
        [user]
      ))[0];
    const decline = async (schedule: string, planner = manager) => {
      const { scheduleId, assignmentId } = await makeAssignment(schedule, 'pending');
      if (planner !== manager) {
        await admin.query(
          `UPDATE schedules sc JOIN departments d ON d.id = sc.department_id
              SET sc.created_by = ?, d.manager_id = NULL WHERE sc.id = ?`,
          [planner, scheduleId]
        );
      }
      expect((await send('patch', `/assignments/${assignmentId}/decline`)).status).toBe(200);
      const [[shift]] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM shifts WHERE schedule_id = ?', [scheduleId]);
      return { body: 'Status Person, 2046-01-01 09:00–17:00.', link: `/shifts?staff=${shift.id}` };
    };

    const notice = await decline('published');
    await decline('draft');
    expect(await declinedOf(manager)).toEqual([notice]);

    // A department without a manager: the author of the schedule hears it.
    const author = await insertUser();
    const toAuthor = await decline('published', author);
    expect(await declinedOf(author)).toEqual([toAuthor]);
  });

  it('refuses to decline a shift already confirmed (#1294)', async () => {
    const { assignmentId } = await makeAssignment('published', 'confirmed');
    expect((await send('patch', `/assignments/${assignmentId}/decline`)).status).toBe(409);
    expect(await statusOf('shift_assignments', assignmentId)).toBe('confirmed');
  });

  describe('archiving (#1206)', () => {
    it('settles the assignments of a schedule that is over', async () => {
      const { scheduleId, shiftId, assignmentId: confirmed } = await makeAssignment('published', 'confirmed', '2020-03-02');
      const invite = async () => {
        const invited = await insertUser();
        const [r] = await admin.query<mysql.ResultSetHeader>(
          `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`,
          [shiftId, invited]
        );
        return { invited, id: r.insertId };
      };
      const unanswered = await invite();
      const present = await invite();
      await admin.query(
        `INSERT INTO attendance_records (user_id, shift_assignment_id, clock_in, clock_out)
         VALUES (?, ?, '2020-03-02 09:00:00', '2020-03-02 17:00:00')`,
        [present.invited, present.id]
      );

      expect((await send('patch', `/schedules/${scheduleId}/archive`)).status).toBe(200);
      expect(await statusOf('schedules', scheduleId)).toBe('archived');
      expect(await statusOf('shift_assignments', confirmed)).toBe('completed');
      expect(await statusOf('shift_assignments', unanswered.id)).toBe('cancelled');
      expect(await statusOf('shift_assignments', present.id)).toBe('completed');
    });

    it.each(['pending', 'confirmed'])('refuses while work is still %s and the last day has not passed', async (status) => {
      const { scheduleId, assignmentId } = await makeAssignment('published', status);
      expect((await send('patch', `/schedules/${scheduleId}/archive`)).status).toBe(409);
      expect(await statusOf('schedules', scheduleId)).toBe('published');
      expect(await statusOf('shift_assignments', assignmentId)).toBe(status);
    });

    it('refuses every write to an archived schedule', async () => {
      const { departmentId: dept, scheduleId, shiftId, assignmentId } = await makeAssignment('archived', 'pending');
      const confirmed = await makeAssignment('archived', 'confirmed');
      const writes: Array<Parameters<typeof send>> = [
        ['post', '/shifts', { scheduleId, departmentId: dept, date: '2046-01-01', startTime: '18:00', endTime: '20:00', minStaff: 1, maxStaff: 1 }],
        ['put', `/shifts/${shiftId}`, { requiredSkills: [] }],
        ['delete', `/shifts/${shiftId}`],
        ['post', '/assignments', { shiftId, userId: await insertUser() }],
        ['put', `/assignments/${assignmentId}`, { notes: 'late' }],
        ['delete', `/assignments/${assignmentId}`],
        ['patch', `/assignments/${assignmentId}/confirm`],
        ['patch', `/assignments/${assignmentId}/decline`],
        ['patch', `/assignments/${confirmed.assignmentId}/complete`],
        ['put', `/schedules/${scheduleId}`, { name: 'Late' }],
        ['post', `/schedules/${scheduleId}/generate`],
      ];
      for (const [method, path, body] of writes) {
        const res = await send(method, path, body);
        expect({ method, path, status: res.status, message: res.body.error?.message }).toEqual({
          method, path, status: 409, message: expect.stringContaining('archived'),
        });
      }
      expect(await statusOf('shift_assignments', assignmentId)).toBe('pending');
      expect(await statusOf('shift_assignments', confirmed.assignmentId)).toBe('confirmed');
    });
  });
});

/** Who hears about a change to a shift, through the real routes. */
describe('notices about published shifts (#1031)', () => {
  const PERSON_PASSWORD = 'notice-password-1';
  let cookie: string;
  let personCookie: string;
  let person: number;
  let day = 0;

  beforeAll(async () => {
    cookie = await authCookie();
    const email = `notices-${Date.now()}@example.com`;
    const [r] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Notice', 'Person', 1)`,
      [email, await bcrypt.hash(PERSON_PASSWORD, 4)]
    );
    person = r.insertId;
    personCookie = await loginCookie(email, PERSON_PASSWORD);
  });

  /** A shift from 09:00 to 17:00, each on a week of its own so that no two conflict. */
  const makeShift = async (status: string): Promise<{ id: number; date: string }> => {
    const date = new Date(Date.UTC(2044, 0, 4 + 7 * day++)).toISOString().slice(0, 10);
    const [sc] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by) VALUES ('Notices', ?, ?, ?, ?, ?)`,
      [date, date, departmentId, status, userId]
    );
    const [sh] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, ?, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [sc.insertId, departmentId, date]
    );
    return { id: sh.insertId, date };
  };

  const send = async (method: 'post' | 'put' | 'patch' | 'delete', path: string, body: object = {}, as = cookie) => {
    const res = await request(app)[method](`/api/v1${path}`).set('Cookie', as).send(body);
    expect({ path, status: res.status, error: res.body.error }).toEqual({ path, status: res.status < 300 ? res.status : 200, error: undefined });
    return res.body.data;
  };

  /** The notices `user` received since the last call. */
  const newNotices = async (user = person): Promise<Array<{ body: string; link: string }>> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT body, link FROM notifications WHERE user_id = ? ORDER BY id`,
      [user]
    );
    await admin.query('DELETE FROM notifications WHERE user_id = ?', [user]);
    return rows as Array<{ body: string; link: string }>;
  };
  const notice = (body: string, link = '/my-shifts') => [{ body, link }];

  it('tells the person when they are assigned, moved and removed', async () => {
    const shift = await makeShift('published');
    const original = `${shift.date} 09:00–17:00`;

    const { id } = await send('post', '/assignments', { shiftId: shift.id, userId: person });
    expect(await newNotices()).toEqual(notice(`Assigned to you: ${original}.`));

    await send('patch', `/assignments/${id}/confirm`);
    await send('put', `/shifts/${shift.id}`, { notes: 'Bring keys' });
    expect(await newNotices()).toEqual([]);

    await send('put', `/shifts/${shift.id}`, { startTime: '10:00', endTime: '18:00' });
    expect(await newNotices()).toEqual(notice(`Moved: ${original} is now ${shift.date} 10:00–18:00.`));

    await send('delete', `/assignments/${id}`);
    expect(await newNotices()).toEqual(notice(`No longer assigned to you: ${shift.date} 10:00–18:00.`));
  });

  it('sends an event to the open pages of the person once each change is saved', async () => {
    const { eventBus } = require('../../services/EventBus') as typeof import('../../services/EventBus');
    const saved: Array<Promise<number>> = [];
    const publish = jest.spyOn(eventBus, 'publish').mockImplementation((to) => {
      if (to === person) {
        saved.push(
          admin
            .query<mysql.RowDataPacket[]>('SELECT id FROM notifications WHERE user_id = ?', [person])
            .then(([rows]) => rows.length)
        );
      }
    });
    const shift = await makeShift('published');
    const { id } = await send('post', '/assignments', { shiftId: shift.id, userId: person });
    await send('put', `/shifts/${shift.id}`, { startTime: '10:00', endTime: '18:00' });
    await send('delete', `/assignments/${id}`);
    await send('post', '/assignments', { shiftId: shift.id, userId: person });
    await send('delete', `/shifts/${shift.id}`);
    publish.mockRestore();
    expect(await Promise.all(saved)).toEqual([1, 2, 3, 4, 5]);
    await newNotices();
  });

  it('tells the person when the assignment or the shift is cancelled or deleted', async () => {
    const endings: Array<(shift: number, assignment: number) => Promise<unknown>> = [
      (shift) => send('delete', `/shifts/${shift}`),
      (shift) => send('put', `/shifts/${shift}`, { status: 'cancelled' }),

      (_shift, assignment) => send('patch', `/assignments/${assignment}/decline`),
    ];
    for (const end of endings) {
      const shift = await makeShift('published');
      const { id } = await send('post', '/assignments', { shiftId: shift.id, userId: person });
      await newNotices();
      await end(shift.id, id);
      expect(await newNotices()).toEqual(notice(`No longer assigned to you: ${shift.date} 09:00–17:00.`));
    }
  });

  it('says nothing about a draft', async () => {
    const shift = await makeShift('draft');
    await send('post', '/assignments', { shiftId: shift.id, userId: person });
    await send('put', `/shifts/${shift.id}`, { startTime: '10:00', endTime: '18:00' });
    await send('delete', `/shifts/${shift.id}`);
    expect(await newNotices()).toEqual([]);
  });

  it('says nothing about a person\'s own action', async () => {
    const shift = await makeShift('published');
    const { id } = await send('post', '/assignments', { shiftId: shift.id, userId: person });
    await newNotices();
    await send('patch', `/assignments/${id}/decline`, {}, personCookie);
    expect(await newNotices()).toEqual([]);

    await newNotices(userId);
    await send('post', '/assignments', { shiftId: (await makeShift('published')).id, userId });
    expect(await newNotices(userId)).toEqual([]);
  });

  it('tells the person once when they are put on call, and when the period is moved, taken from them or deleted', async () => {
    const [period] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO on_call_periods (department_id, date, start_time, end_time, min_staff, max_staff)
       VALUES (?, '2045-01-02', '20:00:00', '23:00:00', 1, 3)`,
      [departmentId]
    );
    await send('post', `/on-call/periods/${period.insertId}/assign`, { userId: person });
    await send('post', `/on-call/periods/${period.insertId}/assign`, { userId: person });
    expect(await newNotices()).toEqual(notice('Assigned to you: on call 2045-01-02 20:00–23:00.', '/on-call'));

    await send('put', `/on-call/periods/${period.insertId}`, { notes: 'Pager 2' });
    expect(await newNotices()).toEqual([]);
    await send('put', `/on-call/periods/${period.insertId}`, { startTime: '21:00' });
    expect(await newNotices()).toEqual(
      notice('Moved: on call 2045-01-02 20:00–23:00 is now on call 2045-01-02 21:00–23:00.', '/on-call')
    );

    const takenOff = notice('No longer assigned to you: on call 2045-01-02 21:00–23:00.', '/on-call');
    await send('delete', `/on-call/periods/${period.insertId}/assign/${person}`);
    expect(await newNotices()).toEqual(takenOff);
    await send('post', `/on-call/periods/${period.insertId}/assign`, { userId: person });
    await newNotices();
    await send('delete', `/on-call/periods/${period.insertId}`);
    expect(await newNotices()).toEqual(takenOff);
  });
});

describe('a cancelled shift is not work (#1289)', () => {
  const name = `cancelled-${Date.now()}`;
  const iso = (days: number) => {
    const today = new Date();
    return new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() + days)).toISOString().slice(0, 10);
  };
  const [first, second] = [iso(210), iso(211)];
  let cookie: string;
  let dept: number;
  let person: number;

  const call = async (method: 'get' | 'post' | 'put' | 'patch', path: string, body?: object) => {
    const res = await request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body);
    expect({ path, error: res.body.error }).toEqual({ path, error: undefined });
    return res.body.data;
  };
  const assignmentsOf = async (shift: number) => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT user_id, status FROM shift_assignments WHERE shift_id = ?', [shift]);
    return rows;
  };
  /** A draft with one shift on each of two days. */
  const draft = async (start = first, end = second) => {
    const schedule = await call('post', '/schedules', { name, departmentId: dept, startDate: start, endDate: end });
    const shifts: number[] = [];
    for (const date of [start, end]) {
      const shift = await call('post', '/shifts', {
        scheduleId: schedule.id, departmentId: dept, date, startTime: '09:00', endTime: '17:00', minStaff: 1, maxStaff: 1,
      });
      shifts.push(shift.id);
    }
    return { id: schedule.id as number, shifts };
  };

  beforeAll(async () => {
    cookie = await authCookie();
    const [d] = await admin.query<mysql.ResultSetHeader>(
      'INSERT INTO departments (name, is_active, org_unit_id) VALUES (?, 1, ?)',
      [name, orgUnitId]
    );
    dept = d.insertId;
    const [p] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Off', 'Duty', 1)`,
      [`${name}@example.com`]
    );
    person = p.insertId;
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [person, dept]);
  });

  it('gets nobody from the solver or by hand, and counts nowhere', async () => {
    const { id, shifts: [cancelled, live] } = await draft();
    await call('post', '/assignments', { shiftId: cancelled, userId: person });
    await call('put', `/shifts/${cancelled}`, { status: 'cancelled' });
    expect(await assignmentsOf(cancelled)).toEqual([{ user_id: person, status: 'cancelled' }]);

    const byHand = await request(app).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId: cancelled, userId: person });
    expect(byHand.status).toBe(409);
    expect(byHand.body.error.message).toMatch(/it is cancelled/);

    expect(await call('post', `/schedules/${id}/generate`, {})).toMatchObject({ status: 'OK', assignmentsCreated: 1 });
    expect(await assignmentsOf(cancelled)).toEqual([{ user_id: person, status: 'cancelled' }]);
    expect(await assignmentsOf(live)).toEqual([{ user_id: person, status: 'pending' }]);

    expect(await call('get', `/schedules/${id}`)).toMatchObject({ totalShifts: 1, totalAssignments: 1 });
    const copy = await call('post', `/schedules/${id}/duplicate`, { name: `${name}-copy`, startDate: iso(217), endDate: iso(218) });
    expect(copy.totalShifts).toBe(1);

    await call('patch', `/schedules/${id}/publish`);
    const { token } = await call('post', '/calendar/tokens', { label: 'Phone' });
    const feed = await request(app).get('/api/v1/calendar/aggregate.ics').query({ token, futureDays: 365 });
    expect(feed.text).toContain(`-shift-${live}@`);
    expect(feed.text).not.toContain(`-shift-${cancelled}@`);
  });

  it('cannot be swapped into', async () => {
    const { id, shifts: [given, wanted] } = await draft(iso(224), iso(225));
    const [own] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [given, userId]
    );
    const [other] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`,
      [wanted, person]
    );
    await call('patch', `/schedules/${id}/publish`);
    await call('put', `/shifts/${wanted}`, { status: 'cancelled' });
    const swap = await request(app).post('/api/v1/shift-swap').set('Cookie', cookie).send({
      requesterAssignmentId: own.insertId, targetAssignmentId: other.insertId,
    });
    expect(swap.status).toBe(409);
    expect(swap.body.error.message).toMatch(/cancelled/);
  });

  it('is refused once somebody has worked it', async () => {
    const { shifts: [worked] } = await draft(iso(231), iso(232));
    await admin.query(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'completed')`, [worked, person]);
    const res = await request(app).put(`/api/v1/shifts/${worked}`).set('Cookie', cookie).send({ status: 'cancelled' });
    expect(res.status).toBe(409);
    expect(await assignmentsOf(worked)).toEqual([{ user_id: person, status: 'completed' }]);
  });
});

describe('on-call periods of a unit, run by its manager (#1012, #1058)', () => {
  let cookie: string;
  let department: number;
  let person: number;

  const insert = async (sql: string, values: unknown[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, values))[0].insertId;

  beforeAll(async () => {
    const PASSWORD = 'on-call-password-1';
    const hash = await bcrypt.hash(PASSWORD, 4);
    const unit = await insert(`INSERT INTO org_units (name, is_active) VALUES ('On-call unit', 1)`, []);
    department = await insert(`INSERT INTO departments (name, is_active, org_unit_id) VALUES ('On-call dept', 1, ?)`, [unit]);
    const member = async (email: string, lastName: string, role: string, scope: number | null) => {
      const id = await insert(
        `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Oncall', ?, 1)`,
        [email, hash, lastName]
      );
      await insert('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [id, unit]);
      await insert(
        'INSERT INTO user_roles (user_id, role_id, scope_org_unit_id) SELECT ?, id, ? FROM roles WHERE name = ?',
        [id, scope, role]
      );
      return id;
    };
    await member('oncall-manager@example.com', 'Manager', 'Manager', unit);
    person = await member('oncall-person@example.com', 'Person', 'Employee', null);
    cookie = await loginCookie('oncall-manager@example.com', PASSWORD);
  });

  const send = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) =>
    request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body);

  const makePeriod = async (date: string, startTime: string, endTime: string): Promise<string> => {
    const res = await send('post', '/on-call/periods', { departmentId: department, date, startTime, endTime });
    expect(res.status).toBe(201);
    return `/on-call/periods/${res.body.data.id}`;
  };

  it('a period is assigned while enough people are on it, and open again without them', async () => {
    const period = await makePeriod('2046-03-05', '20:00', '08:00');
    const status = async () => (await send('get', period)).body.data.status;
    const listed = async (wanted: string) =>
      (await send('get', `/on-call/periods?departmentId=${department}&status=${wanted}`)).body.data.length;

    expect([await status(), await listed('open'), await listed('assigned')]).toEqual(['open', 1, 0]);
    expect((await send('post', `${period}/assign`, { userId: person })).status).toBe(201);
    expect([await status(), await listed('open'), await listed('assigned')]).toEqual(['assigned', 0, 1]);
    expect((await send('get', `${period}/assignments`)).body.data).toEqual([
      expect.objectContaining({ userId: person, userName: 'Oncall Person' }),
    ]);
    expect((await send('delete', `${period}/assign/${person}`)).status).toBe(200);
    expect([await status(), await listed('open'), await listed('assigned')]).toEqual(['open', 1, 0]);
  });

  it('nobody is on call while absent or on shift, nor moved there', async () => {
    const absence = { userId: person, startDate: '2046-04-02', endDate: '2046-04-02', type: 'vacation' };
    expect((await send('post', '/time-off', absence)).status).toBe(201);
    const morning = { ...absence, startDate: '2046-04-03', endDate: '2046-04-03', startTime: '08:00', endTime: '12:00' };
    expect((await send('post', '/time-off', morning)).status).toBe(201);
    const schedule = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status) VALUES ('On-call shifts', '2046-04-01', '2046-04-30', ?, 'published')`,
      [department]
    );
    const shift = await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, '2046-04-09', '09:00:00', '17:00:00', 1, 3, 'open')`,
      [schedule, department]
    );
    await insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [shift, person]);

    const absentDay = await makePeriod('2046-04-02', '18:00', '22:00');
    const absentMorning = await makePeriod('2046-04-03', '10:00', '14:00');
    const presentEvening = await makePeriod('2046-04-03', '18:00', '22:00');
    const intoTheShift = await makePeriod('2046-04-08', '20:00', '10:00');
    const afterTheShift = await makePeriod('2046-04-09', '17:00', '23:00');
    const assign = async (period: string) => {
      const res = await send('post', `${period}/assign`, { userId: person });
      return [res.status, res.body.error?.message];
    };
    expect(await assign(absentDay)).toEqual([409, 'Oncall Person is absent on 2046-04-02']);
    expect(await assign(absentMorning)).toEqual([409, 'Oncall Person is absent on 2046-04-03']);
    expect(await assign(presentEvening)).toEqual([201, undefined]);
    expect(await assign(intoTheShift)).toEqual([409, 'Oncall Person works a shift at that time: 2046-04-09 09:00–17:00']);
    expect(await assign(afterTheShift)).toEqual([201, undefined]);

    expect((await send('put', afterTheShift, { startTime: '16:00' })).status).toBe(409);
    expect((await send('put', afterTheShift, { date: '2046-04-02' })).status).toBe(409);
    expect((await send('put', afterTheShift, { startTime: '18:00' })).status).toBe(200);
    expect((await send('get', afterTheShift)).body.data).toMatchObject({ date: '2046-04-09', startTime: '18:00:00' });
  });
});

describe('a role is granted once per person and scope (#821)', () => {
  const grants = async (personId: number) => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT ur.scope_org_unit_id AS scope, DATE_FORMAT(ur.expires_at, '%Y-%m-%d') AS expires
         FROM user_roles ur JOIN roles r ON r.id = ur.role_id
        WHERE ur.user_id = ? AND r.name = 'Employee' ORDER BY ur.id`,
      [personId]
    );
    return rows.map(({ scope, expires }) => ({ scope, expires }));
  };

  const addPerson = async (email: string): Promise<number> => {
    const [person] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name) VALUES (?, 'x', 'Role', 'Grant')`,
      [email]
    );
    return person.insertId;
  };

  it('granting a permanent role again with an expiry replaces it, apart from the scoped grant', async () => {
    const personId = await addPerson(`grant-${Date.now()}@example.com`);
    const cookie = await authCookie();
    const [[role]] = await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM roles WHERE name = 'Employee'`);
    const grant = (body: object) =>
      request(app).post(`/api/v1/roles/users/${personId}`).set('Cookie', cookie).send({ roleId: role.id, ...body });

    expect((await grant({})).status).toBe(201);
    expect((await grant({ scopeOrgUnitId: orgUnitId })).status).toBe(201);
    expect((await grant({ expiresAt: '2030-06-15T12:00:00+00:00' })).status).toBe(201);

    expect(await grants(personId)).toEqual([
      { scope: null, expires: '2030-06-15' },
      { scope: orgUnitId, expires: null },
    ]);
  });

  it('the upgrade keeps the latest of the duplicates already stored', async () => {
    const files = migrationFiles();
    const fix = files.indexOf('20261223150000_prevent_duplicate_role_grants.sql');
    const upgradeDb = `${ITEST_DB}_upgrade`;
    await admin.query(
      `DROP DATABASE IF EXISTS \`${upgradeDb}\`;
       CREATE DATABASE \`${upgradeDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
       USE \`${upgradeDb}\``
    );
    try {
      await admin.query(migrationUpSql(files.slice(0, fix)));
      const personId = await addPerson('duplicate@example.com');
      await admin.query(
        `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id, expires_at)
         SELECT ?, r.id, g.scope, g.expires FROM roles r
           JOIN (SELECT 1 AS n, NULL AS scope, NULL AS expires
                 UNION ALL SELECT 2, 7, NULL
                 UNION ALL SELECT 3, NULL, '2030-06-15 12:00:00') g
          WHERE r.name = 'Employee' ORDER BY g.n`,
        [personId]
      );

      await admin.query(migrationUpSql(files.slice(fix)));

      expect(await grants(personId)).toEqual([
        { scope: 7, expires: null },
        { scope: null, expires: '2030-06-15' },
      ]);
    } finally {
      await admin.query(`DROP DATABASE \`${upgradeDb}\`; USE \`${ITEST_DB}\``);
    }
  });
});

describe('the duties of a person whose account ends (#1227, #1236)', () => {
  let cookie: string;
  const statuses = async (person: number): Promise<string[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT sa.status FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id WHERE sa.user_id = ? ORDER BY s.date, s.start_time',
      [person]
    );
    return rows.map((row) => row.status as string);
  };
  const onCallDays = async (person: number): Promise<number[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT DATEDIFF(p.date, CURDATE()) AS days FROM on_call_assignments a JOIN on_call_periods p ON p.id = a.period_id
        WHERE a.user_id = ? ORDER BY p.date`,
      [person]
    );
    return rows.map((row) => Number(row.days));
  };
  /**
   * A person on a shift of yesterday, two ahead, and one ahead in an archived
   * schedule; and on call yesterday and in three days.
   */
  const addPersonWithShifts = async (): Promise<number> => {
    const [person] = await admin.query<mysql.ResultSetHeader>(
      "INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Grace', 'Hopper', 1)",
      [`leaver-${Date.now()}-${Math.random()}@example.com`]
    );
    const [archived] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('Archived', CURDATE(), CURDATE() + INTERVAL 27 DAY, ?, 'archived', ?)`,
      [departmentId, userId]
    );
    for (const [schedule, days, status] of [
      [scheduleId, -1, 'confirmed'],
      [scheduleId, 5, 'pending'],
      [scheduleId, 6, 'confirmed'],
      [archived.insertId, 7, 'confirmed'],
    ]) {
      const [shift] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff)
         VALUES (?, ?, CURDATE() + INTERVAL ? DAY, '09:00:00', '17:00:00', 1, 3)`,
        [schedule, departmentId, days]
      );
      await admin.query('INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, ?)', [shift.insertId, person.insertId, status]);
    }
    for (const days of [-1, 3]) {
      const [period] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO on_call_periods (department_id, date, start_time, end_time) VALUES (?, CURDATE() + INTERVAL ? DAY, '20:00:00', '23:00:00')`,
        [departmentId, days]
      );
      await admin.query('INSERT INTO on_call_assignments (period_id, user_id) VALUES (?, ?)', [period.insertId, person.insertId]);
    }
    return person.insertId;
  };
  const FREED = ['confirmed', 'cancelled', 'cancelled', 'confirmed'];

  beforeAll(async () => {
    cookie = await authCookie();
  });

  it.each([
    ['PUT /users/:id', (id: number) => request(app).put(`/api/v1/users/${id}`).send({ isActive: false })],
    ['DELETE /users/:id', (id: number) => request(app).delete(`/api/v1/users/${id}`)],
    ['DELETE /employees/:id', (id: number) => request(app).delete(`/api/v1/employees/${id}`)],
    ['POST /users/:id/erase', (id: number) => request(app).post(`/api/v1/users/${id}/erase`).send({ name: 'Grace Hopper' })],
  ])('%s frees the duties ahead, as many as the account said', async (_route, end) => {
    const person = await addPersonWithShifts();
    const ahead = async () => (await request(app).get(`/api/v1/users/${person}`).set('Cookie', cookie)).body.data;
    expect(await ahead()).toMatchObject({ futureShifts: 2, futureOnCallPeriods: 1 });
    expect((await end(person).set('Cookie', cookie)).status).toBe(200);
    expect(await statuses(person)).toEqual(FREED);
    expect(await onCallDays(person)).toEqual([-1]);
    expect(await ahead()).toMatchObject({ futureShifts: 0, futureOnCallPeriods: 0 });
  });

  it('frees nothing when the change is refused or keeps the account', async () => {
    const person = await addPersonWithShifts();
    const before = await statuses(person);
    const erase = await request(app).post(`/api/v1/users/${person}/erase`).set('Cookie', cookie).send({ name: 'Ada Lovelace' });
    expect(erase.status).toBe(400);
    const edit = await request(app).put(`/api/v1/users/${person}`).set('Cookie', cookie).send({ lastName: 'Murray' });
    expect(edit.status).toBe(200);
    expect(await statuses(person)).toEqual(before);
    expect(await onCallDays(person)).toEqual([-1, 3]);
  });
});

describe('personal data requests (#1036)', () => {
  const EMAIL = `personal-${Date.now()}@example.com`;
  const PERSON_PASSWORD = 'personal-password-1';
  let cookie: string;
  let person: number;
  let timeOff: number;

  const count = async (table: string, where = `user_id = ${person}`): Promise<number> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);
    return Number(rows[0].n);
  };
  const erase = (id: number, name: string, as = cookie) =>
    request(app).post(`/api/v1/users/${id}/erase`).set('Cookie', as).send({ name });
  const addPerson = async (email: string, first: string, last: string): Promise<number> => {
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, employee_id, phone, is_active)
       VALUES (?, ?, ?, ?, ?, '555-0100', 1)`,
      [email, await bcrypt.hash(PERSON_PASSWORD, 4), first, last, email.slice(0, 50)]
    );
    return res.insertId;
  };

  beforeAll(async () => {
    cookie = await authCookie();
    person = await addPerson(EMAIL, 'Ada', 'Lovelace');
    await admin.query('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [person, orgUnitId]);
    await admin.query("INSERT INTO shift_assignments (shift_id, user_id, status, notes) VALUES (?, ?, 'completed', 'Knee injury')", [shiftId, person]);
    await admin.query(
      `INSERT INTO attendance_records (user_id, clock_in, clock_out, status, notes)
       VALUES (?, '2020-03-02 09:00:00', '2020-03-02 17:00:00', 'approved', 'Left for the doctor')`,
      [person]
    );
    const [absence] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO user_unavailability (user_id, start_date, end_date, start_time, end_time, reason)
       VALUES (?, '2020-03-09', '2020-03-09', '08:00', '12:00', 'Surgery')`,
      [person]
    );
    const [request_] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO time_off_requests (user_id, start_date, end_date, start_time, end_time, type, reason, status, unavailability_id)
       VALUES (?, '2020-03-09', '2020-03-09', '08:00', '12:00', 'sick', 'Surgery', 'approved', ?)`,
      [person, absence.insertId]
    );
    timeOff = request_.insertId;
    await admin.query('INSERT INTO leave_entitlements (user_id, year, days) VALUES (?, 2020, 25.5)', [person]);
    await admin.query("INSERT INTO user_custom_fields (user_id, field_key, field_value) VALUES (?, 'allergy', 'Nuts')", [person]);
    await admin.query("INSERT INTO notifications (user_id, type, title, body) VALUES (?, 'info', 'Hello', 'Ada')", [person]);
    await admin.query("INSERT INTO email_outbox (recipient_email, subject) VALUES (?, 'Hello')", [EMAIL]);
    await admin.query("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Employee'", [person]);
  });

  it('is refused to a manager', async () => {
    const email = `privacy-manager-${Date.now()}@example.com`;
    const manager = await addPerson(email, 'Some', 'Manager');
    await admin.query("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Manager'", [manager]);
    const as = await loginCookie(email, PERSON_PASSWORD);
    expect((await request(app).get(`/api/v1/users/${person}/export`).set('Cookie', as)).status).toBe(403);
    expect((await erase(person, 'Ada Lovelace', as)).status).toBe(403);
  });

  // A new table about people is exported, or deleted by an erasure, or both.
  it('knows every table with a user_id', async () => {
    const { SECTIONS, DELETED_FROM } =
      require('../../services/PersonalDataService') as typeof import('../../services/PersonalDataService');
    const known = [...DELETED_FROM, ...Object.values(SECTIONS).map((sql) => /FROM (\w+)/.exec(sql)![1])];
    const [tables] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT TABLE_NAME AS name FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'user_id'"
    );
    expect(tables.length).toBeGreaterThan(0);
    expect(tables.map(({ name }) => name).filter((name) => !known.includes(name))).toEqual([]);
  });

  it('exports the records of the person, days as days and no secrets', async () => {
    const res = await request(app).get(`/api/v1/users/${person}/export`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(`person-${person}.json`);
    expect(res.body.data).toMatchObject({
      account: { email: EMAIL, firstName: 'Ada', phone: '555-0100' },
      history: { userId: person },
      customFields: [{ key: 'allergy', value: 'Nuts' }],
      assignments: [{ status: 'completed', notes: 'Knee injury' }],
      attendance: [{ notes: 'Left for the doctor' }],
      leaveEntitlements: [{ year: 2020, days: '25.5' }],
      timeOff: [{ startDate: '2020-03-09', endDate: '2020-03-09', startTime: '08:00:00', endTime: '12:00:00', type: 'sick', reason: 'Surgery' }],
      unavailability: [{ startDate: '2020-03-09', endDate: '2020-03-09', startTime: '08:00:00', endTime: '12:00:00' }],
      roles: [{ name: 'Employee' }],
    });
    expect(JSON.stringify(res.body)).not.toContain('$2b$');
    expect(await count('audit_logs', `action = 'user.export' AND entity_id = ${person} AND user_id = ${userId}`)).toBe(1);
    expect((await request(app).get('/api/v1/users/99999999/export').set('Cookie', cookie)).status).toBe(404);
  });

  it('refuses the wrong name and one\'s own account', async () => {
    expect((await erase(person, 'Ada Byron')).status).toBe(400);
    expect((await erase(userId, 'Itest Admin')).status).toBe(400);
    expect(await count('users', `id = ${person} AND erased_at IS NULL`)).toBe(1);
  });

  it('erases who the person was and keeps what they did', async () => {
    const session = await loginCookie(EMAIL, PERSON_PASSWORD);
    expect((await erase(person, 'Ada Lovelace')).status).toBe(200);

    const [[account]] = await admin.query<mysql.RowDataPacket[]>('SELECT * FROM users WHERE id = ?', [person]);
    expect(account).toMatchObject({
      email: `erased-${person}@erased.invalid`, first_name: 'Erased', last_name: `person ${person}`,
      employee_id: null, phone: null, is_active: 0,
    });
    for (const table of ['user_custom_fields', 'notifications', 'user_roles', 'refresh_tokens', 'leave_entitlements']) {
      expect([table, await count(table)]).toEqual([table, 0]);
    }
    expect(await count('email_outbox', `recipient_email = '${EMAIL}'`)).toBe(0);
    expect(await count('shift_assignments', `user_id = ${person} AND notes IS NULL`)).toBe(1);
    expect(await count('attendance_records', `user_id = ${person} AND notes IS NULL`)).toBe(1);
    expect(await count('time_off_requests', `user_id = ${person} AND reason IS NULL`)).toBe(1);
    expect(await count('user_unavailability', `user_id = ${person} AND reason IS NULL`)).toBe(1);
    expect(await count('audit_logs', `action = 'user.erase' AND entity_id = ${person} AND user_id = ${userId}`)).toBe(1);

    expect((await request(app).get('/api/v1/auth/verify').set('Cookie', session)).status).toBe(401);
    expect((await erase(person, `Erased person ${person}`)).status).toBe(409);
    const revive = await request(app).put(`/api/v1/users/${person}`).set('Cookie', cookie).send({ isActive: true });
    expect(revive.status).toBe(404);
  });

  it('deletes old records only once a period is set for their type', async () => {
    const { database } = require('../../config/database') as typeof import('../../config/database');
    const { deleteExpiredOnce } = require('../../services/RetentionWorker') as typeof import('../../services/RetentionWorker');
    const setPeriod = (key: string, value: string) =>
      request(app).put(`/api/v1/settings/privacy/${key}`).set('Cookie', cookie).send({ value });

    expect(await deleteExpiredOnce(database.getPool())).toBe(0);
    expect((await setPeriod('time_off_months', '-1')).status).toBe(400);

    // The leave of this year is still counted, however short the period is.
    await admin.query('UPDATE time_off_requests SET start_date = MAKEDATE(YEAR(CURRENT_DATE), 1), end_date = MAKEDATE(YEAR(CURRENT_DATE), 1) WHERE id = ?', [timeOff]);
    expect((await setPeriod('time_off_months', '1')).status).toBe(200);
    await deleteExpiredOnce(database.getPool());
    expect(await count('time_off_requests', `id = ${timeOff}`)).toBe(1);
    await admin.query("UPDATE time_off_requests SET start_date = '2020-03-09', end_date = '2020-03-10' WHERE id = ?", [timeOff]);

    expect((await setPeriod('time_off_months', '12')).status).toBe(200);
    await deleteExpiredOnce(database.getPool());
    expect(await count('time_off_requests', `id = ${timeOff}`)).toBe(0);
    expect(await count('user_unavailability')).toBe(0);
    expect(await count('attendance_records')).toBe(1);

    expect((await setPeriod('attendance_months', '12')).status).toBe(200);
    expect((await setPeriod('notifications_months', '12')).status).toBe(200);
    await deleteExpiredOnce(database.getPool());
    // Nobody has closed that day yet, so its hours exist nowhere else.
    expect(await count('attendance_records')).toBe(1);
    const [period] = await admin.query<mysql.ResultSetHeader>(
      "INSERT INTO attendance_periods (org_unit_id, start_date, end_date) VALUES (?, '2020-03-01', '2020-03-31')",
      [orgUnitId]
    );
    await admin.query('INSERT INTO attendance_period_lines VALUES (?, ?, 8, 0, 0, 0)', [period.insertId, person]);
    await deleteExpiredOnce(database.getPool());
    expect(await count('attendance_records')).toBe(0);
    expect(await count('attendance_period_lines')).toBe(1);
    const reopen = await request(app).delete(`/api/v1/attendance/periods/${period.insertId}`).set('Cookie', cookie);
    expect(reopen.status).toBe(409);
    expect(reopen.body.error.message).toMatch(/records were deleted/);
    expect(await count('audit_logs', "action = 'retention.delete'")).toBeGreaterThanOrEqual(2);
    for (const key of ['time_off_months', 'attendance_months', 'notifications_months']) await setPeriod(key, '0');
  });

  // Last: it leaves the suite with a single active administrator.
  it('never erases the last administrator', async () => {
    const email = `privacy-officer-${Date.now()}@example.com`;
    const officer = await addPerson(email, 'Privacy', 'Officer');
    const [role] = await admin.query<mysql.ResultSetHeader>("INSERT INTO roles (name) VALUES ('Privacy officer')");
    await admin.query(
      "INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN ('privacy.manage', 'role.manage')",
      [role.insertId]
    );
    await admin.query('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [officer, role.insertId]);
    await admin.query(
      `UPDATE users SET is_active = 0
        WHERE id <> ? AND id IN (SELECT ur.user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.is_system = 1)`,
      [userId]
    );
    const refused = await erase(userId, 'Itest Admin', await loginCookie(email, PERSON_PASSWORD));
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/last administrator/);
  });
});

/** What a person does for themselves, through the real routes. */
describe('employee self-service (#1034)', () => {
  const PASSWORD = 'self-service-password-1';
  let planner: string;
  let person: string;
  let personId: number;
  let managerId: number;
  let department: number;
  let schedule: number;

  const insert = async (sql: string, params: unknown[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;

  beforeAll(async () => {
    const hash = await bcrypt.hash(PASSWORD, 4);
    const addPerson = (name: string) =>
      insert('INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, ?, ?, 1)', [
        `self-${name}@example.com`, hash, 'Self', name,
      ]);
    personId = await addPerson('person');
    managerId = await addPerson('manager');
    const unit = await insert('INSERT INTO org_units (name, manager_user_id, is_active) VALUES (?, ?, 1)', ['Self unit', managerId]);
    await insert('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [personId, unit]);
    department = await insert('INSERT INTO departments (name, org_unit_id, manager_id, is_active) VALUES (?, ?, ?, 1)', [
      'Self dept', unit, managerId,
    ]);
    await insert('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [personId, department]);
    schedule = await addSchedule('published');
    planner = await authCookie();
    person = await loginCookie('self-person@example.com', PASSWORD);
  });

  const addSchedule = (status: string) =>
    insert('INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by) VALUES (?, ?, ?, ?, ?, ?)', [
      'Self schedule', inDays(0), inDays(50), department, status, userId,
    ]);
  const addShift = (date: string, { inSchedule = schedule, inDepartment = department } = {}) =>
    insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, ?, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [inSchedule, inDepartment, date]
    );
  const send = (method: 'get' | 'post' | 'patch' | 'delete', path: string, body: object = {}, as = person) =>
    request(app)[method](`/api/v1${path}`).set('Cookie', as).send(body);
  const openIds = async (): Promise<number[]> =>
    (await send('get', '/shifts/open')).body.data.shifts.map((shift: { id: number }) => shift.id);
  const noticesOf = async (user: number, type: string): Promise<string[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT body FROM notifications WHERE user_id = ? AND type = ?', [user, type]);
    return rows.map((row) => row.body);
  };

  it('offers a person the open shifts they can work, and lets them take one', async () => {
    const shift = await addShift(inDays(5));
    const sameTime = await addShift(inDays(5));
    const draft = await addShift(inDays(5), { inSchedule: await addSchedule('draft') });
    const elsewhere = await addShift(inDays(5), { inSchedule: scheduleId, inDepartment: departmentId });
    expect(await openIds()).toEqual([shift, sameTime]);

    const taken = await send('post', `/shifts/${shift}/take`);
    expect(taken.status).toBe(201);
    expect(taken.body.data).toMatchObject({ shiftId: shift, userId: personId, status: 'confirmed' });
    expect(await noticesOf(managerId, 'assignment.taken')).toEqual([`Self person, ${inDays(5)} 09:00–17:00.`]);

    expect(await openIds()).toEqual([]);
    expect((await send('post', `/shifts/${shift}/take`)).status).toBe(409);
    expect((await send('post', `/shifts/${sameTime}/take`)).status).toBe(409);
    expect((await send('post', `/shifts/${draft}/take`)).status).toBe(404);
    expect((await send('post', `/shifts/${elsewhere}/take`)).status).toBe(404);
  });

  it('lets a person take back a shift they had cancelled, but not one they completed', async () => {
    const date = inDays(8);
    const shift = await addShift(date);
    const id = (await send('post', '/assignments', { shiftId: shift, userId: personId }, planner)).body.data.id;
    expect((await send('patch', `/assignments/${id}/decline`)).status).toBe(200);
    await admin.query(`UPDATE shift_assignments SET confirmed_at = '2020-01-01' WHERE id = ?`, [id]);
    expect(await openIds()).toContain(shift);

    const taken = await send('post', `/shifts/${shift}/take`);
    expect(taken.status).toBe(201);
    expect(taken.body.data).toMatchObject({ id, status: 'confirmed' });
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id, status, confirmed_at > NOW() - INTERVAL 1 HOUR AS confirmed_now FROM shift_assignments WHERE shift_id = ?`,
      [shift]
    );
    expect(rows).toEqual([{ id, status: 'confirmed', confirmed_now: 1 }]);
    const notices = await noticesOf(managerId, 'assignment.taken');
    expect(notices.filter((body) => body.includes(date))).toEqual([`Self person, ${date} 09:00–17:00.`]);

    // Still short of people, so only their own completed work keeps it off their list.
    await admin.query('UPDATE shifts SET min_staff = 2 WHERE id = ?', [shift]);
    await admin.query(`UPDATE shift_assignments SET status = 'completed' WHERE id = ?`, [id]);
    expect(await openIds()).not.toContain(shift);
    expect((await send('post', `/shifts/${shift}/take`)).status).toBe(409);
  });

  it('keeps a person off the days they declared, until they take them back', async () => {
    const [startDate, endDate] = [inDays(12), inDays(13)];
    const shift = await addShift(startDate);
    const declared = await send('post', '/time-off/unavailability', { startDate, endDate, reason: 'Exam' });
    expect(declared.status).toBe(201);
    const { id } = declared.body.data;
    expect((await send('get', '/time-off/unavailability')).body.data).toEqual([
      { id, userId: personId, userName: 'Self person', startDate, endDate, reason: 'Exam' },
    ]);
    expect(await noticesOf(managerId, 'unavailability.declared')).toEqual([
      `Self person cannot work from ${startDate} to ${endDate}: Exam.`,
    ]);

    expect(await openIds()).not.toContain(shift);
    expect((await send('post', '/assignments', { shiftId: shift, userId: personId }, planner)).status).toBe(409);
    expect((await send('post', '/time-off/unavailability', { startDate: endDate, endDate })).status).toBe(409);

    expect((await send('delete', `/time-off/unavailability/${id}`)).status).toBe(200);
    expect(await openIds()).toContain(shift);
    expect((await send('post', `/shifts/${shift}/take`)).status).toBe(201);
    expect((await send('post', '/time-off/unavailability', { startDate, endDate })).status).toBe(409);
  });

  it('lets a planner see declared days and remove them, and tells the person', async () => {
    const days = { startDate: inDays(30), endDate: inDays(31) };
    const { id } = (await send('post', '/time-off/unavailability', days)).body.data;
    const listed = (await send('get', '/time-off/unavailability', {}, planner)).body.data;
    expect(listed).toContainEqual({ id, userId: personId, userName: 'Self person', ...days, reason: null });

    expect((await send('delete', `/time-off/unavailability/${id}`, {}, planner)).status).toBe(200);
    expect((await send('get', '/time-off/unavailability')).body.data).toEqual([]);
    expect(await noticesOf(personId, 'unavailability.removed')).toEqual([
      `You can be planned again from ${days.startDate} to ${days.endDate}.`,
    ]);
    expect((await send('delete', `/time-off/unavailability/${id}`, {}, planner)).status).toBe(404);
  });

  it('withdraws approved time off that has not started, and frees its days', async () => {
    const days = { startDate: inDays(20), endDate: inDays(21) };
    const shift = await addShift(days.startDate);
    const declared = (await send('post', '/time-off/unavailability', days)).body.data.id;
    // Approved leave for the same days takes the declaration over.
    const leave = await send('post', '/time-off', { ...days, userId: personId, type: 'vacation' }, planner);
    expect(leave.status).toBe(201);
    expect(leave.body.data).toMatchObject({ status: 'approved', unavailabilityId: declared });
    expect((await send('get', '/time-off/unavailability')).body.data).toEqual([]);
    expect((await send('delete', `/time-off/unavailability/${declared}`)).status).toBe(404);
    expect(await openIds()).not.toContain(shift);

    const withdrawn = await send('post', `/time-off/${leave.body.data.id}/cancel`);
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data).toMatchObject({ status: 'cancelled', unavailabilityId: null });
    expect(await noticesOf(userId, 'time_off.withdrawn')).toEqual([
      `Self person withdrew the time off from ${days.startDate} to ${days.endDate} and can work then.`,
    ]);
    expect(await openIds()).toContain(shift);
  });

  it('keeps a declared day whole when some of its hours are approved as time off', async () => {
    const day = { startDate: inDays(25), endDate: inDays(25) };
    const shift = await addShift(day.startDate);
    await send('post', '/time-off/unavailability', day);
    const hours = { ...day, startTime: '06:00', endTime: '08:00', userId: personId, type: 'sick' };
    expect((await send('post', '/time-off', hours, planner)).status).toBe(201);
    expect(await openIds()).not.toContain(shift);
  });

  it('refuses to declare a day the person is on call', async () => {
    const date = inDays(40);
    const period = await insert(
      "INSERT INTO on_call_periods (department_id, date, start_time, end_time) VALUES (?, ?, '18:00:00', '23:00:00')",
      [department, date]
    );
    await insert('INSERT INTO on_call_assignments (period_id, user_id) VALUES (?, ?)', [period, personId]);
    expect((await send('post', '/time-off/unavailability', { startDate: date, endDate: date })).status).toBe(409);
  });

  it('does not withdraw time off that has started', async () => {
    const days = { startDate: inDays(-1), endDate: inDays(2) };
    const leave = await send('post', '/time-off', { ...days, userId: personId, type: 'sick' }, planner);
    expect((await send('post', `/time-off/${leave.body.data.id}/cancel`)).status).toBe(409);
  });
});

/** A page must not need a list of everybody to show a name or to find a person. */
describe('a large organization (#1351)', () => {
  const people: number[] = [];
  let unit: number;
  let schedule: number;

  const insert = async (sql: string, params: unknown[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
  const get = async (path: string) => {
    const res = await request(app).get(`/api/v1${path}`).set('Cookie', await authCookie());
    expect(res.status).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    for (const last of ['Lovelace', 'Byron']) {
      people.push(await insert(
        "INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', 'Augusta', ?, 1)",
        [`large-${last}@example.com`, last]
      ));
    }
    const [manager, member] = people;
    unit = await insert('INSERT INTO org_units (name, manager_user_id, is_active) VALUES (?, ?, 1)', ['Large unit', manager]);
    await insert('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [member, unit]);
    await insert(
      `INSERT INTO employee_loans (user_id, from_org_unit_id, to_org_unit_id, start_date, end_date, status)
       VALUES (?, ?, ?, CURDATE(), CURDATE(), 'cancelled')`,
      [member, unit, orgUnitId]
    );
    await insert(
      `INSERT INTO approval_steps (workflow_id, step_order, approver_scope, approver_user_id)
       SELECT id, 9, 'company_user', ? FROM approval_workflows WHERE change_type = 'TimeOff.Request'`,
      [manager]
    );
    schedule = await insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('Large schedule', '2032-01-01', '2032-01-07', ?, 'published', ?)`,
      [departmentId, userId]
    );
    await insert(
      `INSERT INTO schedule_replan_proposals (schedule_id, proposed_by, status, engine, payload)
       VALUES (?, ?, 'pending', 'greedy', ?)`,
      [schedule, userId, JSON.stringify({
        assignments: [{ shiftId: 1, userId: manager }],
        brokenCommitments: [{ shiftId: 1, userId: member }],
        keptCommitments: 0,
        totalShifts: 1,
      })]
    );
  });
  afterAll(() => admin.query('DELETE FROM approval_steps WHERE step_order = 9'));

  it('finds a person by the whole name, in the page and in its total', async () => {
    const { data, meta } = await get('/employees?search=augusta%20love&page=1&pageSize=5');
    expect(data.map((person: { id: number }) => person.id)).toEqual([people[0]]);
    expect(meta.total).toBe(1);
  });

  it('names people in the row that refers to them', async () => {
    expect((await get(`/org/units/${unit}`)).data.managerName).toBe('Augusta Lovelace');
    expect((await get('/org/units')).data).toContainEqual(expect.objectContaining({ id: unit, managerName: 'Augusta Lovelace' }));
    expect((await get('/org/units')).data).toContainEqual(expect.objectContaining({ managerUserId: null, managerName: null }));
    expect((await get(`/org/units/${unit}/members`)).data).toEqual([expect.objectContaining({ userName: 'Augusta Byron' })]);
    expect((await get(`/org/loans?userId=${people[1]}`)).data).toEqual([expect.objectContaining({ userName: 'Augusta Byron' })]);
    const steps = (await get('/approval-workflows')).data.flatMap((workflow: { steps: unknown[] }) => workflow.steps);
    expect(steps).toContainEqual(expect.objectContaining({ approverUserId: people[0], approverName: 'Augusta Lovelace' }));
  });

  it('names everybody in a re-plan proposal, also who is not assigned yet', async () => {
    const [proposal] = (await get(`/schedules/${schedule}/replan-proposals`)).data;
    expect(proposal.people).toHaveLength(2);
    expect(proposal.people).toEqual(expect.arrayContaining([
      { id: people[0], name: 'Augusta Lovelace' },
      { id: people[1], name: 'Augusta Byron' },
    ]));
  });
});
