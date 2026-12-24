/**
 * Concurrent writes against a REAL MySQL server.
 *
 * The unit suites mock the pool, and api.integration.test.ts sends one request
 * at a time, so neither can see what happens when two transactions interleave:
 * a check that reads before another transaction's uncommitted insert, or two
 * transactions taking the same locks in opposite orders. Those failures only
 * exist under InnoDB's real locking, so this suite fires genuinely concurrent
 * requests (`Promise.all` over one listening server, each request on its own
 * pooled connection) at the real app and then reads the database directly for
 * the states no interleaving may produce.
 *
 * Run with: npm run test:integration -- concurrency
 * Requires the same MySQL as api.integration.test.ts; provisions and drops its
 * own database (`staff_scheduler_ctest`).
 *
 * @author Luca Ostinelli
 */

// Env before the first `../../config` require: app modules load lazily below.
const CTEST_DB = process.env.CTEST_DB_NAME || 'staff_scheduler_ctest';
process.env.DB_NAME = CTEST_DB;
process.env.NODE_ENV = 'test';
// Redis is not the subject here; the caches fall back in-process (see
// api.integration.test.ts for the same choice).
process.env.REDIS_ENABLED = 'false';
// Nor is the solver: the quick engine keeps the race the subject.
process.env.OPTIMIZATION_ENGINE = 'greedy';

import http from 'http';
import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { migrationUpSql } from '../helpers/schema';

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  dateStrings: ['DATE' as const], // as the app's own pool reads them
};

const ADMIN_EMAIL = 'ctest-admin@example.com';
const ADMIN_PASSWORD = 'ctest-password-123';

let admin: mysql.Connection;
let server: http.Server;
let cookie: string;
let closeAppPool: () => Promise<void>;
let departmentId: number;
let scheduleId: number;

/** Inserts `count` active users and returns their ids. */
const createUsers = async (prefix: string, count: number): Promise<number[]> => {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
       VALUES (?, 'x', 'Ctest', ?, 1)`,
      [`${prefix}-${i}@example.com`, `${prefix}${i}`]
    );
    ids.push(res.insertId);
  }
  return ids;
};

const createOrgUnits = async (prefix: string, count: number): Promise<number[]> => {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const [res] = await admin.query<mysql.ResultSetHeader>(
      `INSERT INTO org_units (name, description, parent_id, manager_user_id, is_active)
       VALUES (?, 'concurrency', NULL, NULL, 1)`,
      [`${prefix} ${i}`]
    );
    ids.push(res.insertId);
  }
  return ids;
};

beforeAll(async () => {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${CTEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${CTEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${CTEST_DB}\``);
  await admin.query(migrationUpSql());

  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 4);
  const [userRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO users (email, password_hash, first_name, last_name, is_active)
     VALUES (?, ?, 'Ctest', 'Admin', 1)`,
    [ADMIN_EMAIL, passwordHash]
  );
  await admin.query(
    `INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Administrator'`,
    [userRes.insertId]
  );
  const [deptRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO departments (name, description, is_active) VALUES ('Ctest Dept', 'concurrency', 1)`
  );
  departmentId = deptRes.insertId;
  const [schedRes] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
     VALUES ('Ctest Schedule', CURDATE(), CURDATE() + INTERVAL 60 DAY, ?, 'draft', ?)`,
    [departmentId, userRes.insertId]
  );
  scheduleId = schedRes.insertId;

  const { database } = require('../../config/database');
  const { buildApp } = require('../../app');
  // One listening server for the whole suite: supertest against a bare app
  // would open a server per request, which is concurrency of a sort, but a
  // single server is what production has.
  server = buildApp(database.getPool(), { silent: true }).listen(0);
  closeAppPool = () => database.close();

  const login = await request(server).post('/api/v1/auth/login').send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  expect(login.status).toBe(200);
  const setCookie = login.headers['set-cookie'] as unknown as string[];
  cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
}, 90_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (closeAppPool) await closeAppPool();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS \`${CTEST_DB}\``);
    await admin.end();
  }
}, 30_000);

// ── #964: concurrent org-unit placements ─────────────────────────────────────

describe('POST /org/units/{id}/members under concurrency (#964)', () => {
  const place = (unitId: number, userId: number, isPrimary: boolean) =>
    request(server)
      .post(`/api/v1/org/units/${unitId}/members`)
      .set('Cookie', cookie)
      .send({ userId, isPrimary });

  it('places one person in several units at once as primary: every request succeeds, one primary remains', async () => {
    const [person] = await createUsers('same-person', 1);
    const units = await createOrgUnits('Same person unit', 12);

    const responses = await Promise.all(units.map((unitId) => place(unitId, person, true)));

    expect(responses.map((r) => r.status)).toEqual(units.map(() => 201));
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS memberships, SUM(is_primary) AS primaries FROM user_org_units WHERE user_id = ?`,
      [person]
    );
    expect(Number(rows[0].memberships)).toBe(units.length);
    expect(Number(rows[0].primaries)).toBe(1);
  }, 60_000);

  it('places many people at once, each in two units: every request succeeds, one primary per person', async () => {
    const people = await createUsers('many-people', 16);
    const units = await createOrgUnits('Many people unit', 2);

    const responses = await Promise.all(
      people.flatMap((userId) => units.map((unitId) => place(unitId, userId, true)))
    );

    expect(responses.filter((r) => r.status !== 201).map((r) => [r.status, r.body?.error?.code])).toEqual([]);
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, SUM(is_primary) AS primaries FROM user_org_units
        WHERE user_id IN (${people.map(() => '?').join(', ')}) GROUP BY user_id`,
      people
    );
    expect(rows).toHaveLength(people.length);
    expect(rows.map((r) => Number(r.primaries))).toEqual(people.map(() => 1));
  }, 60_000);
});

// ── #829: concurrent assignments ─────────────────────────────────────────────

/**
 * The load harness reproduced it at 8–16 concurrent requests: K requests
 * booking one person onto K overlapping shifts all commit, because the
 * overlap check is a plain read that cannot see the other transactions'
 * uncommitted inserts. Exactly one may succeed. The capacity case (K people
 * onto a one-seat shift) is the control: that path already serialized on the
 * shift row, and must keep doing so.
 */
describe('POST /assignments under concurrency (#829)', () => {
  const K = 12;
  let dayOffset = 10;

  /** Inserts `count` shifts on one day of the schedule, all 09:00-17:00. */
  const createShifts = async (count: number, maxStaff: number): Promise<number[]> => {
    dayOffset += 2;
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      const [res] = await admin.query<mysql.ResultSetHeader>(
        `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
         VALUES (?, ?, CURDATE() + INTERVAL ? DAY, '09:00:00', '17:00:00', 1, ?, 'open')`,
        [scheduleId, departmentId, dayOffset, maxStaff]
      );
      ids.push(res.insertId);
    }
    return ids;
  };

  const assign = (shiftId: number, userId: number, target = server) =>
    request(target).post('/api/v1/assignments').set('Cookie', cookie).send({ shiftId, userId });

  const statusesOf = (responses: request.Response[]) =>
    responses.map((r) => `${r.status}${r.status === 201 ? '' : `:${r.body?.error?.code}`}`).sort();

  it.each([2, K])('books one person onto %i overlapping shifts at once: exactly one succeeds, the others 409', async (count) => {
    const [person] = await createUsers(`overlap-person-${count}`, 1);
    const shifts = await createShifts(count, 3);

    const responses = await Promise.all(shifts.map((shiftId) => assign(shiftId, person)));

    expect(statusesOf(responses)).toEqual(['201', ...Array(count - 1).fill('409:CONFLICT')].sort());
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM shift_assignments WHERE user_id = ? AND status IN ('pending', 'confirmed')`,
      [person]
    );
    expect(Number(rows[0].n)).toBe(1);
  }, 60_000);

  it('does not stall when bookings for one person outnumber the pool: no check waits for a second connection', async () => {
    const { buildApp } = require('../../app');
    const smallPool = mysql.createPool({ ...DB, database: CTEST_DB, connectionLimit: 2 });
    const smallServer: http.Server = buildApp(smallPool, { silent: true }).listen(0);
    try {
      const [person] = await createUsers('small-pool-person', 1);
      const shifts = await createShifts(K, 3);

      const started = Date.now();
      const responses = await Promise.all(shifts.map((shiftId) => assign(shiftId, person, smallServer)));

      expect(statusesOf(responses)).toEqual(['201', ...Array(K - 1).fill('409:CONFLICT')].sort());
      // Far below the 50 s lock wait timeout that ends a stall.
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await new Promise<void>((resolve) => smallServer.close(() => resolve()));
      await smallPool.end();
    }
  }, 120_000);

  it('assigns K people at once to a shift with one seat: exactly one succeeds (the capacity control)', async () => {
    const people = await createUsers('capacity-person', K);
    const [shift] = await createShifts(1, 1);

    const responses = await Promise.all(people.map((userId) => assign(shift, userId)));

    expect(statusesOf(responses)).toEqual(['201', ...Array(K - 1).fill('409:CONFLICT')].sort());
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM shift_assignments WHERE shift_id = ? AND status IN ('pending', 'confirmed')`,
      [shift]
    );
    expect(Number(rows[0].n)).toBe(1);
  }, 60_000);

  it('books different people onto overlapping shifts at once without refusing any of them', async () => {
    // The per-person lock must serialize one person's bookings only: K
    // people, each onto their own shift of the same hours, all succeed.
    const people = await createUsers('parallel-person', K);
    const shifts = await createShifts(K, 3);

    const responses = await Promise.all(people.map((userId, i) => assign(shifts[i], userId)));

    expect(statusesOf(responses)).toEqual(Array(K).fill('201'));
  }, 60_000);
});

// ── #987: every other writer that places people ──────────────────────────────

/**
 * The optimizer, a replan, a swap approval and a shift edit all put people on
 * shifts, and used to do it on what was true when their input was read. Each
 * must refuse a person who has been booked elsewhere since.
 */
describe('placing people without POST /assignments (#987)', () => {
  let elsewhere: { departmentId: number; scheduleId: number };
  let adminId: number;
  /** Days no other test in this file books anyone on. */
  let day = 100;

  const insert = async (sql: string, params: unknown[]): Promise<number> => {
    const [res] = await admin.query<mysql.ResultSetHeader>(sql, params);
    return res.insertId;
  };
  const createSchedule = (department: number, status: string): Promise<number> =>
    insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES ('Placement', CURDATE() + INTERVAL 90 DAY, CURDATE() + INTERVAL 400 DAY, ?, ?, ?)`,
      [department, status, adminId]
    );
  const createShift = (onDay: number, start: string, end: string, schedule = elsewhere): Promise<number> =>
    insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL ? DAY, ?, ?, 1, 3, 'open')`,
      [schedule.scheduleId, schedule.departmentId, onDay, start, end]
    );
  const book = (shiftId: number, userId: number): Promise<number> =>
    insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [shiftId, userId]);
  const shiftsOf = async (userId: number): Promise<number[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT shift_id FROM shift_assignments WHERE user_id = ? AND status IN ('pending', 'confirmed') ORDER BY shift_id`,
      [userId]
    );
    return rows.map((r) => r.shift_id as number);
  };
  const publish = (schedule: number) =>
    request(server).patch(`/api/v1/schedules/${schedule}/publish`).set('Cookie', cookie).send({});
  const pinsOf = async (schedule: number): Promise<number[]> => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT sa.is_pinned FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id WHERE s.schedule_id = ?',
      [schedule]
    );
    return rows.map((r) => r.is_pinned as number);
  };
  const post = (path: string, body: object = {}) =>
    request(server).post(`/api/v1${path}`).set('Cookie', cookie).send(body);

  beforeAll(async () => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT id FROM users WHERE email = ?', [ADMIN_EMAIL]);
    adminId = rows[0].id;
    const other = await insert(`INSERT INTO departments (name, is_active) VALUES ('Elsewhere', 1)`, []);
    elsewhere = { departmentId: other, scheduleId: await createSchedule(other, 'published') };
  });

  beforeEach(() => {
    day += 10;
  });

  /** Resolves once a request waits for a row of `table`. */
  const lockWaitedFor = async (table: string): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        `SELECT 1 FROM performance_schema.data_lock_waits w
           JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
          WHERE l.OBJECT_SCHEMA = ? AND l.OBJECT_NAME = ?`,
        [CTEST_DB, table]
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`no request ever waited for a row of ${table}`);
  };

  it('a generated draft waits for a booking in flight, and withholds the shift it overlaps', async () => {
    const [person] = await createUsers('optimizer-person', 1);
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [person, departmentId]);
    const draft = { departmentId, scheduleId: await createSchedule(departmentId, 'draft') };
    await createShift(day, '09:00:00', '17:00:00', draft);
    const taken = await createShift(day, '12:00:00', '20:00:00');

    const rival = await mysql.createConnection({ ...DB, database: CTEST_DB });
    try {
      await rival.beginTransaction();
      await rival.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [person]);
      await rival.query(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [taken, person]);
      // The solve reads its input now, when nobody else can see that booking.
      const generated = Promise.resolve(post(`/schedules/${draft.scheduleId}/generate`));
      await lockWaitedFor('users');
      await rival.commit();

      const res = await generated;
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        assignmentsCreated: 0,
        coveragePercentage: 0,
        degraded: true,
        degradedReason: expect.stringContaining('OVERLAP'),
      });
      expect(await shiftsOf(person)).toEqual([taken]);
    } finally {
      await rival.end();
    }
  }, 60_000);

  it('a schedule published while it is being generated gets no draft rows (#1222)', async () => {
    const [person] = await createUsers('published-meanwhile', 1);
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [person, departmentId]);
    const draft = { departmentId, scheduleId: await createSchedule(departmentId, 'draft') };
    const shift = await createShift(day, '09:00:00', '17:00:00', draft);
    const assigned = async () => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT user_id FROM shift_assignments WHERE shift_id = ?', [shift]);
      return rows;
    };

    const publisher = await mysql.createConnection({ ...DB, database: CTEST_DB });
    try {
      await publisher.beginTransaction();
      await publisher.query(`UPDATE schedules SET status = 'published', published_at = NOW() WHERE id = ?`, [draft.scheduleId]);
      // The run reads its input now, when the schedule is still a draft to everyone else.
      const generated = Promise.resolve(post(`/schedules/${draft.scheduleId}/generate`));
      await lockWaitedFor('schedules');
      await publisher.commit();

      const res = await generated;
      expect([res.status, res.body.error?.code]).toEqual([409, 'CONFLICT']);
      expect(await assigned()).toEqual([]);
    } finally {
      await publisher.end();
    }

    // Asked again, the published schedule gets a plan to review.
    const again = await post(`/schedules/${draft.scheduleId}/generate`);
    expect([again.status, again.body.data?.status]).toEqual([200, 'PROPOSED']);
    expect(await assigned()).toEqual([]);
  }, 60_000);

  it('publishes while a booking holds one of the shifts, and pins everyone booked before or after (#1260)', async () => {
    const draft = { departmentId, scheduleId: await createSchedule(departmentId, 'draft') };
    const shift = await createShift(day, '09:00:00', '17:00:00', draft);
    const [before, after] = await createUsers('publish-person', 2);
    await book(shift, before);

    const booking = await mysql.createConnection({ ...DB, database: CTEST_DB });
    try {
      await booking.beginTransaction();
      await booking.query('SELECT id FROM shifts WHERE id = ? FOR UPDATE', [shift]);
      // Publishing holds the schedule by now, so waiting for the shift would be half of a deadlock.
      expect((await publish(draft.scheduleId)).status).toBe(200);
      await booking.commit();
    } finally {
      await booking.end();
    }

    expect((await post('/assignments', { shiftId: shift, userId: after })).status).toBe(201);
    expect(await pinsOf(draft.scheduleId)).toEqual([1, 1]);
  }, 60_000);

  it('publishing and booking at the same time all succeed, and every booking is pinned (#1260)', async () => {
    const PEOPLE = 8;
    for (let round = 0; round < 10; round++) {
      const draft = { departmentId, scheduleId: await createSchedule(departmentId, 'draft') };
      const people = await createUsers(`publish-round-${round}`, PEOPLE);
      const shifts: number[] = [];
      for (let i = 0; i < PEOPLE; i++) shifts.push(await createShift(day, '09:00:00', '17:00:00', draft));

      const responses = await Promise.all([
        ...people.slice(0, PEOPLE / 2).map((userId, i) => post('/assignments', { shiftId: shifts[i], userId })),
        publish(draft.scheduleId),
        ...people.slice(PEOPLE / 2).map((userId, i) => post('/assignments', { shiftId: shifts[PEOPLE / 2 + i], userId })),
      ]);

      expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 200, 201, 201, 201, 201]);
      expect(await pinsOf(draft.scheduleId)).toEqual(Array(PEOPLE).fill(1));
    }
  }, 60_000);

  it('deletes a draft while people are booked onto it (#1260)', async () => {
    for (let round = 0; round < 10; round++) {
      const draft = { departmentId, scheduleId: await createSchedule(departmentId, 'draft') };
      const people = await createUsers(`delete-round-${round}`, 4);
      const shifts: number[] = [];
      for (let i = 0; i < people.length; i++) shifts.push(await createShift(day, '09:00:00', '17:00:00', draft));

      const [deleted] = await Promise.all([
        request(server).delete(`/api/v1/schedules/${draft.scheduleId}`).set('Cookie', cookie),
        ...people.map((userId, i) => post('/assignments', { shiftId: shifts[i], userId })),
      ]);

      expect(deleted.status).toBe(200);
      for (const userId of people) expect(await shiftsOf(userId)).toEqual([]);
    }
  }, 60_000);

  it('refuses an open shift whose schedule is archived while someone takes it (#1034)', async () => {
    const department = await insert(`INSERT INTO departments (name, is_active) VALUES ('Archived meanwhile', 1)`, []);
    await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [adminId, department]);
    const live = { departmentId: department, scheduleId: await createSchedule(department, 'published') };
    const shift = await createShift(day, '09:00:00', '17:00:00', live);

    const archiver = await mysql.createConnection({ ...DB, database: CTEST_DB });
    try {
      await archiver.beginTransaction();
      await archiver.query(`UPDATE schedules SET status = 'archived' WHERE id = ?`, [live.scheduleId]);
      // The shift is still offered to everyone else.
      const taken = Promise.resolve(post(`/shifts/${shift}/take`));
      await lockWaitedFor('schedules');
      await archiver.commit();
      expect((await taken).status).toBe(409);
    } finally {
      await archiver.end();
    }
    expect(await shiftsOf(adminId)).not.toContain(shift);
  }, 60_000);

  it('a replan approved days later is refused whole when one of its people has been booked since', async () => {
    const [booked, free] = await createUsers('replan-person', 2);
    const live = { departmentId, scheduleId: await createSchedule(departmentId, 'published') };
    const shift = await createShift(day, '09:00:00', '17:00:00', live);
    const proposal = await insert(
      `INSERT INTO schedule_replan_proposals (schedule_id, proposed_by, status, engine, payload)
       VALUES (?, ?, 'pending', 'greedy', ?)`,
      [
        live.scheduleId,
        adminId,
        JSON.stringify({
          assignments: [booked, free].map((userId) => ({ shiftId: shift, userId })),
          brokenCommitments: [],
          keptCommitments: 0,
          totalShifts: 1,
        }),
      ]
    );
    const taken = await createShift(day, '12:00:00', '20:00:00');
    const booking = await book(taken, booked);
    const apply = () => post(`/schedules/${live.scheduleId}/replan-proposals/${proposal}/apply`);

    const refused = await apply();
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'PLACEMENT_REFUSED']);
    expect(await shiftsOf(free)).toEqual([]);

    // Still pending, so it applies once the clash is gone.
    await admin.query('DELETE FROM shift_assignments WHERE id = ?', [booking]);
    expect((await apply()).status).toBe(200);
    expect([await shiftsOf(booked), await shiftsOf(free)]).toEqual([[shift], [shift]]);
  });

  it('a swap approval racing a booking of the same person: exactly one of them goes through', async () => {
    const swapStep = `SELECT s.workflow_id, s.id, s.step_order FROM approval_steps s
                        JOIN approval_workflows w ON w.id = s.workflow_id
                       WHERE w.change_type = 'ShiftSwap.Request' ORDER BY s.step_order DESC LIMIT 1`;
    for (let round = 0; round < 8; round++) {
      const [person, colleague] = await createUsers(`swap-person-${round}`, 2);
      const own = await createShift(day, '09:00:00', '17:00:00');
      const other = await createShift(day + 2, '09:00:00', '17:00:00');
      const overlapping = await createShift(day + 2, '12:00:00', '20:00:00');
      const swap = await insert(
        `INSERT INTO shift_swap_requests
           (requester_user_id, requester_assignment_id, target_user_id, target_assignment_id, status)
         VALUES (?, ?, ?, ?, 'pending')`,
        [person, await book(own, person), colleague, await book(other, colleague)]
      );
      await insert(
        `INSERT INTO pending_approvals (shift_swap_request_id, workflow_id, step_id, step_order, assigned_to_user_id)
         SELECT ?, step.workflow_id, step.id, step.step_order, ? FROM (${swapStep}) step`,
        [swap, adminId]
      );

      const [approved, assigned] = await Promise.all([
        post(`/shift-swap/${swap}/approve`),
        post('/assignments', { shiftId: overlapping, userId: person }),
      ]);

      const outcome = [approved.status, assigned.status];
      expect([[200, 409], [409, 201]]).toContainEqual(outcome);
      expect(await shiftsOf(person)).toEqual(approved.status === 200 ? [other] : [own, overlapping]);
      expect(await shiftsOf(colleague)).toEqual(approved.status === 200 ? [own] : [other]);
    }
  }, 60_000);

  it('a shift is not moved onto another shift of someone assigned to it', async () => {
    const [person] = await createUsers('moved-person', 1);
    const shift = await createShift(day, '09:00:00', '12:00:00');
    await book(shift, person);
    await book(await createShift(day, '19:00:00', '22:00:00'), person);
    const edit = (body: object) => request(server).put(`/api/v1/shifts/${shift}`).set('Cookie', cookie).send(body);
    const hours = async () => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT start_time, end_time, notes FROM shifts WHERE id = ?', [shift]);
      return rows[0];
    };

    const refused = await edit({ startTime: '18:00', endTime: '21:00', notes: 'late' });
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'PLACEMENT_REFUSED']);
    expect(await hours()).toEqual({ start_time: '09:00:00', end_time: '12:00:00', notes: null });

    // The two shifts were already closer than the rest rule allows. An edit is
    // refused for making that worse, not for leaving it (#1224).
    const closer = await edit({ startTime: '10:00', endTime: '13:00' });
    expect(closer.body.error).toMatchObject({ code: 'PLACEMENT_REFUSED', details: [{ code: 'MIN_REST_HOURS' }] });
    expect((await edit({ startTime: '08:30', endTime: '11:30' })).status).toBe(200);
    expect((await edit({ startTime: '08:30', notes: 'bring keys' })).status).toBe(200);
    expect((await edit({ startTime: '08:00', endTime: '11:00' })).status).toBe(200);
    expect(await hours()).toEqual({ start_time: '08:00:00', end_time: '11:00:00', notes: 'bring keys' });
  });
});

// ── #1034: people taking an open shift ───────────────────────────────────────

it('two people take the last place of a shift at once: one gets it, confirmed, and the other 409', async () => {
  const people = await createUsers('taker', 2);
  const [manager] = await createUsers('taker-manager', 1);
  await admin.query('UPDATE users SET password_hash = ? WHERE id IN (?)', [await bcrypt.hash(ADMIN_PASSWORD, 4), people]);
  const insert = async (sql: string, params: unknown[]): Promise<number> =>
    (await admin.query<mysql.ResultSetHeader>(sql, params))[0].insertId;
  const department = await insert(`INSERT INTO departments (name, manager_id, is_active) VALUES ('Takers', ?, 1)`, [manager]);
  await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES ?', [people.map((id) => [id, department])]);
  const schedule = await insert(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
     VALUES ('Takers', CURDATE(), CURDATE() + INTERVAL 30 DAY, ?, 'published', ?)`,
    [department, manager]
  );
  const cookies = await Promise.all(
    people.map(async (_id, i) => {
      const login = await request(server).post('/api/v1/auth/login').send({ email: `taker-${i}@example.com`, password: ADMIN_PASSWORD });
      return (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    })
  );

  for (let round = 0; round < 8; round++) {
    // Room for both, so only the number of people the shift needs decides.
    const shift = await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL ? DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [schedule, department, 3 + round * 2]
    );
    const taken = await Promise.all(cookies.map((c) => request(server).post(`/api/v1/shifts/${shift}/take`).set('Cookie', c)));

    expect(taken.map((r) => r.status).sort()).toEqual([201, 409]);
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT status FROM shift_assignments WHERE shift_id = ?', [shift]);
    expect(rows).toEqual([{ status: 'confirmed' }]);
    const [notices] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'assignment.taken'`,
      [manager]
    );
    expect(Number(notices[0].n)).toBe(round + 1);
  }
}, 60_000);
