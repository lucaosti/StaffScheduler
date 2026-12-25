#!/usr/bin/env ts-node
/**
 * Grows the demo database to the size of a real organization (#958):
 * LOAD_PEOPLE more people and LOAD_YEARS of history for everyone. Runs after
 * scripts/seed-demo.ts and does nothing when LOAD_PEOPLE is 0.
 *
 * People are split into departments of 50, each with its own unit and manager.
 * Every department runs three turns a day in periods of 28 days, and each
 * person works five days in seven: the past periods are archived, the current
 * one and the next are published. The demo departments get history up to their
 * own first schedule, so the demo accounts have a past as well.
 *
 * Each role is granted for the unit of the person. The pages refuse a list of
 * more than 5000 rows (#1351), so no organization of this size can give its
 * people a role over the whole of it.
 *
 * WHY SQL AND NOT THE API. Ten thousand people over three years are about seven
 * million assignments: through the write path that is days, set-based it is
 * minutes. The rows respect the rules the API enforces, which the validator
 * check of invariants.ts confirms on every published schedule.
 *
 * @author Luca Ostinelli
 */

import mysql from 'mysql2/promise';

// The k6 scripts rebuild the same accounts from this number (k6/lib.js).
const DEPARTMENT_SIZE = 50;
const PERIOD_DAYS = 28;
const LEAVES_EVERY_PERIODS = 3;
const SCHEDULE_NAME = 'Load period';

const PEOPLE = Number(process.env.LOAD_PEOPLE ?? 0);
const PERIODS = Math.ceil((Number(process.env.LOAD_YEARS ?? 3) * 365) / PERIOD_DAYS);

/** Early, early, late, late, night, then two days off: every change of turn leaves more than 11 hours. */
const TURNS = `(SELECT 0 AS turn, '06:00' AS starts, '14:00' AS ends
      UNION ALL SELECT 1, '14:00', '22:00' UNION ALL SELECT 2, '22:00', '06:00')`;
const DAY_OF_ROTA = 'MOD(TO_DAYS(s.date) + m.place, 7)';

async function people(db: mysql.Connection): Promise<void> {
  const departments = Math.ceil(PEOPLE / DEPARTMENT_SIZE);
  await db.query(
    `INSERT INTO users (email, password_hash, first_name, last_name, employee_id, position, hourly_rate, is_active)
     SELECT CONCAT('load', n.i, '@demo.staffscheduler.local'), a.password_hash, 'Load', n.i, CONCAT('LOAD', n.i), 'Nurse', 20, 1
       FROM numbers n JOIN users a ON a.email = 'admin@demo.staffscheduler.local'
      WHERE n.i < ?`,
    [PEOPLE]
  );
  await db.query(
    `INSERT INTO org_units (name, parent_id, manager_user_id)
     SELECT CONCAT('Load ', n.i), root.id, u.id
       FROM numbers n
       JOIN (SELECT id FROM org_units WHERE parent_id IS NULL ORDER BY id LIMIT 1) root
       JOIN users u ON u.employee_id = CONCAT('LOAD', n.i * ?)
      WHERE n.i < ?`,
    [DEPARTMENT_SIZE, departments]
  );
  await db.query(
    `INSERT INTO departments (name, manager_id, org_unit_id)
     SELECT name, manager_user_id, id FROM org_units WHERE name LIKE 'Load %'`
  );
  await db.query(
    `INSERT INTO user_departments (user_id, department_id)
     SELECT u.id, d.id
       FROM numbers n
       JOIN users u ON u.employee_id = CONCAT('LOAD', n.i)
       JOIN departments d ON d.name = CONCAT('Load ', n.i DIV ?)
      WHERE n.i < ?`,
    [DEPARTMENT_SIZE, PEOPLE]
  );
  await db.query(
    `INSERT INTO user_org_units (user_id, org_unit_id, is_primary)
     SELECT ud.user_id, d.org_unit_id, 1
       FROM user_departments ud JOIN departments d ON d.id = ud.department_id
      WHERE d.name LIKE 'Load %'`
  );
  await db.query(
    `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id)
     SELECT u.id, r.id, uo.org_unit_id
       FROM users u
       JOIN user_org_units uo ON uo.user_id = u.id
       JOIN roles r ON r.name = IF(EXISTS (SELECT 1 FROM departments d WHERE d.manager_id = u.id), 'Manager', 'Employee')
      WHERE u.employee_id LIKE 'LOAD%'`
  );
  // The rule that makes a planning decision read months of shifts.
  await db.query(
    `INSERT INTO policies (scope_type, policy_key, policy_value, description, imposed_by_user_id)
     SELECT 'global', 'max_average_hours_week', '{"hours": 48, "weeks": 17}', 'Load test', id
       FROM users WHERE email = 'admin@demo.staffscheduler.local'`
  );
}

async function period(db: mysql.Connection, offset: number, adminId: number): Promise<void> {
  const [[{ start }]] = await db.query<mysql.RowDataPacket[]>(
    'SELECT CURDATE() + INTERVAL ? DAY AS start',
    [offset * PERIOD_DAYS - PERIOD_DAYS / 2]
  );
  await db.query(
    `INSERT INTO schedules (name, department_id, start_date, end_date, status, created_by, published_by, published_at)
     SELECT ?, d.id, ?, ? + INTERVAL ? DAY, IF(? + INTERVAL ? DAY < CURDATE(), 'archived', 'published'), ?, ?, ?
       FROM departments d
       LEFT JOIN (SELECT department_id, MIN(start_date) AS first_day FROM schedules WHERE name <> ? GROUP BY department_id) demo
              ON demo.department_id = d.id
      WHERE demo.first_day IS NULL OR ? + INTERVAL ? DAY < demo.first_day`,
    [
      SCHEDULE_NAME, start, start, PERIOD_DAYS - 1, start, PERIOD_DAYS - 1, adminId, adminId, start,
      SCHEDULE_NAME, start, PERIOD_DAYS,
    ]
  );
  await db.query(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff)
     SELECT sch.id, sch.department_id, sch.start_date + INTERVAL n.i DAY, t.starts, t.ends, 5, 20
       FROM schedules sch
       JOIN numbers n ON n.i < ?
       JOIN ${TURNS} t
      WHERE sch.start_date = ? AND sch.name = ?`,
    [PERIOD_DAYS, start, SCHEDULE_NAME]
  );
  await db.query(
    `INSERT INTO shift_assignments (shift_id, user_id, status, assigned_by, is_pinned, assigned_at)
     SELECT s.id, m.user_id, IF(s.date < CURDATE(), 'completed', 'confirmed'), ?, 1, ?
       FROM schedules sch
       JOIN shifts s ON s.schedule_id = sch.id
       JOIN members m ON m.department_id = s.department_id
      WHERE sch.start_date = ? AND sch.name = ?
        AND ${DAY_OF_ROTA} < 5 AND ${DAY_OF_ROTA} DIV 2 = HOUR(s.start_time) DIV 8`,
    [adminId, start, start, SCHEDULE_NAME]
  );
  await db.query(
    `INSERT INTO attendance_records (user_id, shift_assignment_id, clock_in, clock_out, status, reviewer_id, reviewed_at)
     SELECT sa.user_id, sa.id, TIMESTAMP(s.date, s.start_time), TIMESTAMP(s.date, s.start_time) + INTERVAL 8 HOUR,
            'approved', ?, TIMESTAMP(s.date, s.start_time) + INTERVAL 1 DAY
       FROM schedules sch
       JOIN shifts s ON s.schedule_id = sch.id
       JOIN shift_assignments sa ON sa.shift_id = s.id
      WHERE sch.start_date = ? AND sch.name = ? AND s.date < CURDATE() - INTERVAL 1 DAY`,
    [adminId, start, SCHEDULE_NAME]
  );
  if (offset > 0) return;
  await db.query(
    `INSERT INTO notifications (user_id, type, title, is_read, created_at)
     SELECT m.user_id, 'schedule.published', 'Schedule published', ? < CURDATE() - INTERVAL 30 DAY, ? + INTERVAL n.i DAY
       FROM members m JOIN numbers n ON n.i < 4`,
    [start, start]
  );
  await db.query(
    `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, description, created_at)
     SELECT ?, 'assignment.create', 'assignment', m.user_id, 'Load test', ? + INTERVAL n.i DAY
       FROM members m JOIN numbers n ON n.i < 8`,
    [adminId, start]
  );
  if (offset === 0 || offset % LEAVES_EVERY_PERIODS !== 0) return;
  await db.query(
    `INSERT INTO time_off_requests (user_id, start_date, end_date, status, reviewer_id, reviewed_at)
     SELECT m.user_id, ? + INTERVAL MOD(m.place, 24) DAY, ? + INTERVAL MOD(m.place, 24) + 4 DAY, 'approved', ?, ?
       FROM members m`,
    [start, start, adminId, start]
  );
}

/** What approving a request leaves behind: the absence, and the decided approval. */
async function leaves(db: mysql.Connection): Promise<void> {
  await db.query(
    `INSERT INTO user_unavailability (user_id, start_date, end_date, reason)
     SELECT user_id, start_date, end_date, CONCAT('[time-off-request:', id, '] vacation')
       FROM time_off_requests WHERE status = 'approved' AND unavailability_id IS NULL`
  );
  await db.query(
    `UPDATE time_off_requests r
       JOIN user_unavailability un ON un.reason = CONCAT('[time-off-request:', r.id, '] vacation') AND un.user_id = r.user_id
        SET r.unavailability_id = un.id
      WHERE r.unavailability_id IS NULL`
  );
  await db.query(
    `INSERT INTO pending_approvals
       (time_off_request_id, workflow_id, step_id, step_order, assigned_to_user_id, decided_by_user_id, status, decided_at, created_at)
     SELECT r.id, w.id, st.id, st.step_order, r.reviewer_id, r.reviewer_id, 'approved', r.reviewed_at, r.reviewed_at
       FROM time_off_requests r
       JOIN approval_workflows w ON w.change_type = 'TimeOff.Request'
       JOIN approval_steps st ON st.workflow_id = w.id AND st.step_order = 1
      WHERE r.status = 'approved' AND NOT EXISTS (SELECT 1 FROM pending_approvals pa WHERE pa.time_off_request_id = r.id)`
  );
}

async function main(): Promise<void> {
  if (PEOPLE === 0) return;
  const db = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    dateStrings: true,
  });
  try {
    // The rows are consistent by construction; checking each foreign key would take most of the time.
    await db.query('SET SESSION foreign_key_checks = 0, unique_checks = 0, cte_max_recursion_depth = 1000000');
    await db.query('CREATE TEMPORARY TABLE numbers (i INT PRIMARY KEY)');
    await db.query(
      `INSERT INTO numbers WITH RECURSIVE n AS (SELECT 0 AS i UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) SELECT i FROM n`,
      [Math.max(PEOPLE, PERIOD_DAYS)]
    );
    const [[admin]] = await db.query<mysql.RowDataPacket[]>(
      `SELECT id FROM users WHERE email = 'admin@demo.staffscheduler.local'`
    );
    await people(db);
    // Everyone works in their first department only, or they would be booked twice.
    await db.query(
      `CREATE TEMPORARY TABLE members (PRIMARY KEY (department_id, place))
       SELECT department_id, ROW_NUMBER() OVER (PARTITION BY department_id ORDER BY user_id) AS place, user_id
         FROM (SELECT user_id, department_id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY id) AS nth
                 FROM user_departments) ud
        WHERE nth = 1`
    );
    for (let offset = -PERIODS; offset <= 1; offset++) await period(db, offset, admin.id);
    await leaves(db);
    // Fresh statistics, as MySQL's own background recalculation leaves them.
    await db.query(
      `ANALYZE TABLE users, user_departments, user_org_units, user_roles, departments, org_units, schedules, shifts,
         shift_assignments, attendance_records, notifications, audit_logs, time_off_requests, user_unavailability, pending_approvals`
    );
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
