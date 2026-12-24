#!/usr/bin/env ts-node
/**
 * Demo seed script.
 *
 * Populates the database with a deterministic, obviously-fake dataset so the
 * app feels alive out of the box. Covers every implemented feature:
 *   - Multiple schedules per department (archived / published / draft)
 *   - Shifts, assignments (confirmed + pending)
 *   - Time-off requests (pending / approved / rejected)
 *   - Shift swap requests (pending / approved / declined)
 *   - On-call periods and assignments
 *   - Employee loans (approved / pending)
 *   - Org-unit tree with memberships
 *   - Policies and policy exceptions
 *   - Delegations (active + expired)
 *   - User preferences, declared unavailability, leave days and public holidays
 *   - Attendance records (approved and waiting)
 *   - User custom fields (directory)
 *   - Calendar tokens (with readable raw tokens printed to console)
 *   - In-app notifications
 *   - Audit log entries
 *
 * Requests, decisions and on-call duties are made through the services of the
 * app, so each has the approval, effect, notice and audit entry it has there.
 *
 * Idempotent: every run wipes the demo rows and re-creates them, so it is
 * safe to call repeatedly.
 *
 * Marks the runtime mode as `demo` in `system_settings(category='runtime',
 * key='mode')`. The frontend reads this via `/api/system/info` to render the
 * demo banner.
 *
 * Demo password (the same for every seeded user): `demo1234`.
 *
 * Usage:
 *   npm run db:seed:demo
 *
 * @author Luca Ostinelli
 */

import dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import bcrypt from 'bcrypt';
import mysql from 'mysql2/promise';
import { logger } from '../src/config/logger';
import { DAY_MS, dateToMs } from '../src/optimization/shiftTime';
import { AttendanceService } from '../src/services/AttendanceService';
import { EmployeeLoanService } from '../src/services/EmployeeLoanService';
import { NotificationService } from '../src/services/NotificationService';
import { OnCallService } from '../src/services/OnCallService';
import { findUnplaceable, type Placement } from '../src/services/placement';
import { PolicyExceptionService } from '../src/services/PolicyExceptionService';
import { ShiftSwapService } from '../src/services/ShiftSwapService';
import { TimeOffService } from '../src/services/TimeOffService';
import { DateUtils } from '../src/utils';
import { ABSENT_SQL } from '../src/utils/sql';

dotenv.config();

const DEMO_PASSWORD = 'demo1234';
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'demo', 'data.json');

// ── Types ───────────────────────────────────────────────────────────────────

interface DemoUser {
  email: string;
  firstName: string;
  lastName: string;
  role: 'admin' | 'manager' | 'employee';
  employeeId: string;
  departments: string[];
  managesDepartment?: string;
  skillsByName: string[];
  position?: string;
  phone?: string;
  hourlyRate?: number;
}

interface DemoCustomField {
  userEmail: string;
  key: string;
  value: string;
  isPublic: boolean;
}

interface DemoDelegation {
  delegatorEmail: string;
  delegateeEmail: string;
  permissionCodes: string[];
  daysFromNow: number;
  note: string;
}

interface DemoShiftTemplate {
  name: string;
  department: string;
  startTime: string;
  endTime: string;
  minStaff: number;
  maxStaff: number;
  skillsByName: string[];
}

interface DemoSchedule {
  name: string;
  department: string;
  status: 'draft' | 'published' | 'archived';
  startDayOffset: number;
  endDayOffset: number;
  templates: string[];
}

interface DemoFixture {
  departments: { name: string; description: string }[];
  skills: { name: string; description: string }[];
  users: DemoUser[];
  customFields: DemoCustomField[];
  delegations: DemoDelegation[];
  shiftTemplates: DemoShiftTemplate[];
  schedules: DemoSchedule[];
  unavailability: { userEmail: string; daysFromNow: number[]; reason: string }[];
  preferences: {
    userEmail: string;
    maxHoursPerWeek: number;
    minHoursPerWeek: number;
    maxConsecutiveDays: number;
  }[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'staff_scheduler',
  dateStrings: ['DATE' as const], // as the app's own pool reads them
};

const dateOffset = (daysFromNow = 0): string => {
  const d = new Date();
  d.setDate(d.getDate() + daysFromNow);
  return DateUtils.toLocalDateString(d);
};

const sha256 = (raw: string): string =>
  crypto.createHash('sha256').update(raw).digest('hex');

// ── Wipe ─────────────────────────────────────────────────────────────────────

const wipeAll = async (conn: mysql.Connection): Promise<void> => {
  await conn.query('SET FOREIGN_KEY_CHECKS = 0');
  const tables = [
    'audit_logs',
    'notifications',
    // Instance data for the generic approval engine — must go before the
    // entity tables below (time_off_requests, employee_loans,
    // shift_swap_requests) so a reseed never leaves
    // orphaned pending_approvals/decision_reassignments rows pointing at
    // entity ids that no longer exist once those tables are truncated.
    // (approval_workflows/approval_steps are static config seeded once by
    // the schema migrations, not demo data, so they are intentionally not
    // wiped here.)
    'decision_reassignments',
    'pending_approvals',
    'shift_swap_requests',
    'time_off_requests',
    'on_call_assignments',
    'on_call_periods',
    'calendar_tokens',
    'attendance_period_lines',
    'attendance_periods',
    'attendance_records',
    'shift_assignments',
    'shift_skills',
    'shifts',
    'shift_template_skills',
    'shift_templates',
    'schedules',
    'user_preferences',
    'user_shift_preferences',
    'user_unavailability',
    'leave_entitlements',
    'public_holidays',
    'user_custom_fields',
    'user_skills',
    'user_departments',
    'user_roles',
    'delegations',
    'policy_exception_requests',
    'policies',
    'employee_loans',
    'user_org_units',
    'org_units',
    'skills',
    'departments',
    'users',
  ];
  for (const table of tables) {
    await conn.query(`TRUNCATE TABLE \`${table}\``);
  }
  await conn.query('SET FOREIGN_KEY_CHECKS = 1');
};

// ── Role helpers ─────────────────────────────────────────────────────────────

const ROLE_NAME_BY_KEY: Record<DemoUser['role'], string> = {
  admin: 'Administrator',
  manager: 'Manager',
  employee: 'Employee',
};

const loadRoleIds = async (conn: mysql.Connection): Promise<Map<string, number>> => {
  const [rows] = await conn.execute<mysql.RowDataPacket[]>('SELECT id, name FROM roles');
  const map = new Map<string, number>();
  for (const row of rows as Array<{ id: number; name: string }>) map.set(row.name, row.id);
  return map;
};

const assignRole = async (
  conn: mysql.Connection,
  userId: number,
  roleId: number | undefined
): Promise<void> => {
  if (!roleId) return;
  await conn.execute(
    'INSERT IGNORE INTO user_roles (user_id, role_id, scope_org_unit_id) VALUES (?, ?, NULL)',
    [userId, roleId]
  );
};

// ── Core inserts ─────────────────────────────────────────────────────────────

const insertDepartments = async (
  conn: mysql.Connection,
  fixture: DemoFixture
): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  for (const dept of fixture.departments) {
    const [res] = await conn.execute<mysql.ResultSetHeader>(
      'INSERT INTO departments (name, description, is_active) VALUES (?, ?, 1)',
      [dept.name, dept.description]
    );
    map.set(dept.name, res.insertId);
  }
  return map;
};

const insertSkills = async (
  conn: mysql.Connection,
  fixture: DemoFixture
): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  for (const skill of fixture.skills) {
    const [res] = await conn.execute<mysql.ResultSetHeader>(
      'INSERT INTO skills (name, description, is_active) VALUES (?, ?, 1)',
      [skill.name, skill.description]
    );
    map.set(skill.name, res.insertId);
  }
  return map;
};

const insertUsers = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  deptIds: Map<string, number>,
  skillIds: Map<string, number>,
  roleIds: Map<string, number>
): Promise<Map<string, number>> => {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 4);
  const map = new Map<string, number>();

  for (const user of fixture.users) {
    const [res] = await conn.execute<mysql.ResultSetHeader>(
      `INSERT INTO users
         (email, password_hash, first_name, last_name, employee_id,
          position, phone, hourly_rate, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        user.email, passwordHash, user.firstName, user.lastName, user.employeeId,
        user.position ?? '[DEMO]',
        user.phone ?? '+39 000 0000000',
        user.hourlyRate ?? 0,
      ]
    );
    const userId = res.insertId;
    map.set(user.email, userId);
    await assignRole(conn, userId, roleIds.get(ROLE_NAME_BY_KEY[user.role]));

    for (const deptName of user.departments) {
      const deptId = deptIds.get(deptName);
      if (!deptId) throw new Error(`Unknown department in fixture: ${deptName}`);
      await conn.execute(
        'INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)',
        [userId, deptId]
      );
    }

    for (const skillName of user.skillsByName) {
      const skillId = skillIds.get(skillName);
      if (!skillId) throw new Error(`Unknown skill in fixture: ${skillName}`);
      await conn.execute(
        'INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, 3)',
        [userId, skillId]
      );
    }
  }

  for (const user of fixture.users) {
    if (!user.managesDepartment) continue;
    const userId = map.get(user.email)!;
    const deptId = deptIds.get(user.managesDepartment);
    if (!deptId) throw new Error(`Unknown managed department: ${user.managesDepartment}`);
    await conn.execute('UPDATE departments SET manager_id = ? WHERE id = ?', [userId, deptId]);
  }

  return map;
};

/**
 * Synthetic department + employee generator.
 * Creates an `Operations` department with 50 synthetic employees.
 */
const BULK_DEPT_NAME = 'Operations';
const BULK_DEPT_DESCRIPTION = '[DEMO] Operations department (50 employees)';
const BULK_EMPLOYEE_COUNT = 50;

const insertBulkOperationsDepartment = async (
  conn: mysql.Connection,
  deptIds: Map<string, number>,
  skillIds: Map<string, number>,
  userIds: Map<string, number>,
  roleIds: Map<string, number>
): Promise<void> => {
  const [deptRes] = await conn.execute<mysql.ResultSetHeader>(
    'INSERT INTO departments (name, description, is_active) VALUES (?, ?, 1)',
    [BULK_DEPT_NAME, BULK_DEPT_DESCRIPTION]
  );
  const deptId = deptRes.insertId;
  deptIds.set(BULK_DEPT_NAME, deptId);

  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 4);

  const skillRotation = [
    skillIds.get('IV Therapy'),
    skillIds.get('CPR Certified'),
    skillIds.get('Pharmacology'),
  ].filter((id): id is number => typeof id === 'number');

  for (let i = 1; i <= BULK_EMPLOYEE_COUNT; i++) {
    const padded = String(i).padStart(3, '0');
    const email = `ops${padded}@demo.staffscheduler.local`;
    const employeeId = `DEMO-OPS-${padded}`;

    const [userRes] = await conn.execute<mysql.ResultSetHeader>(
      `INSERT INTO users
         (email, password_hash, first_name, last_name, employee_id,
          position, phone, hourly_rate, is_active)
       VALUES (?, ?, 'Employee', ?, ?, '[DEMO] Operations', '+39 000 0000000', 25.00, 1)`,
      [email, passwordHash, padded, employeeId]
    );
    const userId = userRes.insertId;
    userIds.set(email, userId);
    await assignRole(conn, userId, roleIds.get('Employee'));

    await conn.execute(
      'INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)',
      [userId, deptId]
    );

    if (skillRotation.length > 0) {
      const skillId = skillRotation[i % skillRotation.length];
      await conn.execute(
        'INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, 3)',
        [userId, skillId]
      );
    }
  }

  logger.info(
    `Demo seed: synthetic department "${BULK_DEPT_NAME}" with ${BULK_EMPLOYEE_COUNT} employees inserted.`
  );
};

// ── Custom fields ─────────────────────────────────────────────────────────────

const insertCustomFields = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  userIds: Map<string, number>
): Promise<void> => {
  for (const field of fixture.customFields) {
    const userId = userIds.get(field.userEmail);
    if (!userId) continue;
    await conn.execute(
      `INSERT INTO user_custom_fields (user_id, field_key, field_value, is_public)
       VALUES (?, ?, ?, ?)`,
      [userId, field.key, field.value, field.isPublic ? 1 : 0]
    );
  }
  logger.info(`Demo seed: ${fixture.customFields.length} user custom fields inserted.`);
};

// ── Delegations ───────────────────────────────────────────────────────────────

const insertDelegations = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  userIds: Map<string, number>
): Promise<void> => {
  for (const delegation of fixture.delegations) {
    const delegatorId = userIds.get(delegation.delegatorEmail);
    const delegateeId = userIds.get(delegation.delegateeEmail);
    if (!delegatorId || !delegateeId) continue;

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + delegation.daysFromNow);

    const startsAt = new Date(expiresAt.getTime() - 15 * DAY_MS);

    await conn.execute(
      `INSERT INTO delegations
         (delegator_id, delegatee_id, permission_codes, starts_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        delegatorId,
        delegateeId,
        JSON.stringify(delegation.permissionCodes),
        startsAt,
        expiresAt,
      ]
    );
  }
  logger.info(`Demo seed: ${fixture.delegations.length} delegations inserted.`);
};

// ── Shift templates ───────────────────────────────────────────────────────────

const insertShiftTemplates = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  deptIds: Map<string, number>,
  skillIds: Map<string, number>
): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  for (const tpl of fixture.shiftTemplates) {
    const deptId = deptIds.get(tpl.department);
    if (!deptId) throw new Error(`Unknown department for template: ${tpl.department}`);
    const [res] = await conn.execute<mysql.ResultSetHeader>(
      `INSERT INTO shift_templates
         (name, description, department_id, start_time, end_time,
          min_staff, max_staff, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [tpl.name, `[DEMO] ${tpl.name}`, deptId, tpl.startTime, tpl.endTime, tpl.minStaff, tpl.maxStaff]
    );
    map.set(tpl.name, res.insertId);

    for (const skillName of tpl.skillsByName) {
      const skillId = skillIds.get(skillName);
      if (!skillId) continue;
      await conn.execute(
        'INSERT INTO shift_template_skills (template_id, skill_id) VALUES (?, ?)',
        [res.insertId, skillId]
      );
    }
  }
  return map;
};

// ── Schedules + shifts + assignments ─────────────────────────────────────────

interface PlannedAssignment extends Placement {
  status: 'completed' | 'confirmed' | 'pending';
}

/** Days in a row each person works; the rest of the week is off. */
const ROTA_WORKDAYS = 4;

/**
 * Builds all schedules defined in the fixture. Each schedule entry specifies:
 *   - department, status, day offsets, which templates to use
 *
 * For archived and published schedules, shifts are created and assignments
 * are planned: everyone works the same four days of each week, moving from the
 * first template to the last. That leaves room under every limit of the demo,
 * so a change to a schedule is not refused for hours. Draft schedules get
 * shifts but nobody on them, simulating a schedule still being built.
 *
 * Returns who is planned where, for `insertAssignments`.
 */
const insertAllSchedules = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  deptIds: Map<string, number>,
  templateIds: Map<string, number>,
  userIds: Map<string, number>,
  adminEmail: string
): Promise<PlannedAssignment[]> => {
  const adminId = userIds.get(adminEmail)!;

  const allUsersRes = await conn.execute<mysql.RowDataPacket[]>(
    `SELECT u.id, GROUP_CONCAT(d.name) AS dept_names
     FROM users u
     LEFT JOIN user_departments ud ON u.id = ud.user_id
     LEFT JOIN departments d ON ud.department_id = d.id
     GROUP BY u.id
     ORDER BY u.id`
  );
  const usersByDept = new Map<string, number[]>();
  for (const row of allUsersRes[0] as Array<{ id: number; dept_names: string | null }>) {
    for (const name of (row.dept_names || '').split(',')) {
      if (!name) continue;
      if (!usersByDept.has(name)) usersByDept.set(name, []);
      usersByDept.get(name)!.push(row.id);
    }
  }

  let totalSchedules = 0;
  let totalShifts = 0;
  const planned: PlannedAssignment[] = [];

  for (const sched of fixture.schedules) {
    const deptId = deptIds.get(sched.department);
    if (!deptId) throw new Error(`Unknown department for schedule: ${sched.department}`);

    const startDate = dateOffset(sched.startDayOffset);
    const endDate = dateOffset(sched.endDayOffset);

    const [res] = await conn.execute<mysql.ResultSetHeader>(
      `INSERT INTO schedules
         (name, description, department_id, start_date, end_date,
          status, created_by, published_at, notes)
       VALUES (?, '[DEMO]', ?, ?, ?, ?, ?,
               ${sched.status !== 'draft' ? 'NOW()' : 'NULL'},
               '[DEMO]')`,
      [sched.name, deptId, startDate, endDate, sched.status, adminId]
    );
    const scheduleId = res.insertId;
    totalSchedules++;

    const days = sched.endDayOffset - sched.startDayOffset + 1;

    for (let dayIdx = 0; dayIdx < days; dayIdx++) {
      const day = dateOffset(sched.startDayOffset + dayIdx);
      const dayNumber = dateToMs(day) / DAY_MS;

      for (const [tplIndex, tplName] of sched.templates.entries()) {
        const tpl = fixture.shiftTemplates.find((t) => t.name === tplName);
        if (!tpl) continue;
        const tplId = templateIds.get(tplName);
        const tplDeptId = deptIds.get(tpl.department)!;
        if (!tplId) continue;

        const [shiftRes] = await conn.execute<mysql.ResultSetHeader>(
          `INSERT INTO shifts
             (schedule_id, department_id, template_id, date,
              start_time, end_time, min_staff, max_staff, status, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', '[DEMO]')`,
          [scheduleId, tplDeptId, tplId, day, tpl.startTime, tpl.endTime, tpl.minStaff, tpl.maxStaff]
        );
        const shiftId = shiftRes.insertId;
        totalShifts++;

        // Draft schedules get no assignments — they're still being planned.
        if (sched.status === 'draft') continue;

        const candidates = usersByDept.get(tpl.department) || [];
        candidates.forEach((userId, i) => {
          const dayOfRota = (dayNumber + i) % 7;
          if (Math.floor((dayOfRota * sched.templates.length) / ROTA_WORKDAYS) !== tplIndex) return;
          const status = sched.status === 'archived' ? 'completed' : planned.length % 2 === 0 ? 'confirmed' : 'pending';
          planned.push({ shiftId, userId, status });
        });
      }
    }
  }

  logger.info(
    `Demo seed: ${totalSchedules} schedules, ${totalShifts} shifts inserted.`
  );
  return planned;
};

/**
 * Books the planned people, except where the app itself would refuse them: a
 * person of two departments, or one who is absent. Runs once the skills,
 * absences, preferences and policies it is judged by are in place.
 */
const insertAssignments = async (
  conn: mysql.Connection,
  planned: PlannedAssignment[],
  adminId: number
): Promise<void> => {
  const refusals = await findUnplaceable(conn as mysql.PoolConnection, planned);
  const refused = new Set(refusals.map((r) => `${r.shiftId}:${r.userId}`));
  const booked = planned.filter((p) => !refused.has(`${p.shiftId}:${p.userId}`));
  await conn.query('INSERT INTO shift_assignments (shift_id, user_id, status, assigned_by, is_pinned) VALUES ?', [
    // Pinned, as publishing leaves them: the engine plans around what people were told.
    booked.map((p) => [p.shiftId, p.userId, p.status, adminId, true]),
  ]);
  logger.info(`Demo seed: ${booked.length} assignments inserted.`);
};

// ── Unavailability + preferences ──────────────────────────────────────────────

const insertUnavailability = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  userIds: Map<string, number>
): Promise<void> => {
  for (const block of fixture.unavailability) {
    const userId = userIds.get(block.userEmail);
    if (!userId) continue;
    const start = dateOffset(Math.min(...block.daysFromNow));
    const end = dateOffset(Math.max(...block.daysFromNow));
    await conn.execute(
      'INSERT INTO user_unavailability (user_id, start_date, end_date, reason) VALUES (?, ?, ?, ?)',
      [userId, start, end, block.reason]
    );
  }
};

const insertPreferences = async (
  conn: mysql.Connection,
  fixture: DemoFixture,
  userIds: Map<string, number>
): Promise<void> => {
  for (const pref of fixture.preferences) {
    const userId = userIds.get(pref.userEmail);
    if (!userId) continue;
    await conn.execute(
      `INSERT INTO user_preferences
         (user_id, max_hours_per_week, min_hours_per_week, max_consecutive_days, notes)
       VALUES (?, ?, ?, ?, '[DEMO]')`,
      [userId, pref.maxHoursPerWeek, pref.minHoursPerWeek, pref.maxConsecutiveDays]
    );
  }
  await conn.query('INSERT INTO user_shift_preferences (user_id, weekday, time_of_day, wish) VALUES ?', [
    [
      [userIds.get('emp01@demo.staffscheduler.local'), 1, 'morning', 'preferred'],
      [userIds.get('emp01@demo.staffscheduler.local'), 6, 'night', 'avoided'],
      [userIds.get('emp05@demo.staffscheduler.local'), 0, 'morning', 'avoided'],
    ],
  ]);
};

// ── Org tree + policies ───────────────────────────────────────────────────────

/**
 * Tree shape (3 levels):
 *   Hospital
 *   ├─ Clinical Area
 *   │   ├─ Emergency Department  (managed by emergency.manager)
 *   │   ├─ ICU
 *   │   ├─ Surgery               (managed by surgery.manager)
 *   │   ├─ Pediatrics            (managed by pediatrics.manager)
 *   │   └─ Nursing
 *   └─ Operations Area
 *       └─ Operations
 *
 * Each department is linked to its unit, and everyone's primary unit is that of
 * their first department: without one, no approver resolves for their requests.
 */
const insertOrgTreeAndPolicies = async (
  conn: mysql.Connection,
  deptIds: Map<string, number>,
  userIds: Map<string, number>,
  templateIds: Map<string, number>,
  skillIds: Map<string, number>
): Promise<RequestContext> => {
  const adminId = userIds.get('admin@demo.staffscheduler.local')!;
  const managerId =
    userIds.get('emergency.manager@demo.staffscheduler.local') ??
    userIds.get('surgery.manager@demo.staffscheduler.local') ??
    adminId;
  const opsLeadId = userIds.get('ops001@demo.staffscheduler.local') ?? null;

  const insertUnit = async (
    name: string,
    parentId: number | null,
    managerUserId: number | null
  ): Promise<number> => {
    const [res] = await conn.execute<mysql.ResultSetHeader>(
      `INSERT INTO org_units (name, description, parent_id, manager_user_id, is_active)
       VALUES (?, ?, ?, ?, 1)`,
      [name, `[DEMO] ${name}`, parentId, managerUserId]
    );
    return res.insertId;
  };

  const hospitalId        = await insertUnit('Hospital', null, adminId);
  const clinicalId        = await insertUnit('Clinical Area', hospitalId, adminId);
  const operationsAreaId  = await insertUnit('Operations Area', hospitalId, adminId);
  const emergencyUnitId   = await insertUnit('Emergency Department', clinicalId, managerId);
  const icuId             = await insertUnit('ICU', clinicalId, managerId);
  const surgeryUnitId     = await insertUnit('Surgery', clinicalId, userIds.get('surgery.manager@demo.staffscheduler.local') ?? adminId);
  const pediatricsUnitId  = await insertUnit('Pediatrics', clinicalId, userIds.get('pediatrics.manager@demo.staffscheduler.local') ?? adminId);
  const nursingUnitId     = await insertUnit('Nursing', clinicalId, adminId);
  const operationsUnitId  = await insertUnit('Operations', operationsAreaId, opsLeadId ?? adminId);

  const unitByDepartment: Record<string, number> = {
    Emergency: emergencyUnitId,
    Surgery: surgeryUnitId,
    Pediatrics: pediatricsUnitId,
    Nursing: nursingUnitId,
    [BULK_DEPT_NAME]: operationsUnitId,
  };
  for (const [name, deptId] of deptIds) {
    const unitId = unitByDepartment[name];
    if (!unitId) throw new Error(`No org unit for demo department: ${name}`);
    await conn.execute('UPDATE departments SET org_unit_id = ? WHERE id = ?', [unitId, deptId]);
  }

  await conn.execute(
    `INSERT INTO user_org_units (user_id, org_unit_id, is_primary)
     SELECT ud.user_id, d.org_unit_id,
            ud.id = (SELECT MIN(f.id) FROM user_departments f WHERE f.user_id = ud.user_id)
       FROM user_departments ud
       JOIN departments d ON d.id = ud.department_id
      WHERE ud.user_id <> ?`,
    [adminId]
  );
  await conn.execute(
    'INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1), (?, ?, 0)',
    [adminId, hospitalId, managerId, icuId]
  );

  const year = new Date().getFullYear();
  await conn.execute('INSERT INTO public_holidays (org_unit_id, date, name) VALUES (?, ?, ?), (?, ?, ?)', [
    hospitalId, `${year}-12-25`, 'Christmas Day', hospitalId, `${year + 1}-01-01`, "New Year's Day",
  ]);
  // Next year too: near the end of this one, the leave asked for falls in it.
  await conn.execute(
    'INSERT INTO leave_entitlements (user_id, year, days) SELECT id, ?, 25 FROM users UNION ALL SELECT id, ?, 25 FROM users',
    [year, year + 1]
  );

  await conn.execute(
    `INSERT INTO policies
       (scope_type, scope_id, policy_key, policy_value, description,
        imposed_by_user_id, is_active)
     VALUES ('global', NULL, 'min_rest_hours', ?, '[DEMO] Minimum rest hours between shifts', ?, 1)`,
    [JSON.stringify({ hours: 11 }), adminId]
  );
  await conn.execute(
    `INSERT INTO policies
       (scope_type, scope_id, policy_key, policy_value, description,
        imposed_by_user_id, is_active)
     VALUES ('global', NULL, 'max_hours_week', ?, '[DEMO] Cap weekly hours', ?, 1)`,
    [JSON.stringify({ hours: 48 }), adminId]
  );
  const nightTemplateId = templateIds.get('Emergency Night')!;
  const [triageRes] = await conn.execute<mysql.ResultSetHeader>(
    `INSERT INTO policies
       (scope_type, scope_id, policy_key, policy_value, description,
        imposed_by_user_id, is_active)
     VALUES ('shift_template', ?, 'skill_required', ?, '[DEMO] Emergency nights need triage', ?, 1)`,
    [nightTemplateId, JSON.stringify({ skillIds: [skillIds.get('Triage')] }), adminId]
  );

  logger.info('Demo seed: org tree, memberships, policies inserted.');
  return { operationsUnitId, emergencyUnitId, icuId, triagePolicyId: triageRes.insertId };
};

// ── Calendar tokens ───────────────────────────────────────────────────────────

/**
 * Generates a readable raw token for every seeded user and stores its
 * SHA-256 hash. The raw tokens are printed so demo users can immediately
 * subscribe their calendar clients without going through the UI.
 */
const insertCalendarTokens = async (
  conn: mysql.Connection,
  userIds: Map<string, number>
): Promise<void> => {
  const feedSamples: string[] = [];
  let counter = 0;
  for (const [email, userId] of userIds) {
    counter += 1;
    const rawToken = `demo-${userId.toString().padStart(4, '0')}-${counter
      .toString(36)
      .padStart(6, '0')}`;
    const tokenHash = sha256(rawToken);
    await conn.execute(
      // A label is required now that a person may hold several feeds; the seed
      // gives one so the demo shows the list as a real account would look.
      'INSERT INTO calendar_tokens (user_id, label, token_hash) VALUES (?, ?, ?)',
      [userId, 'Demo subscription', tokenHash]
    );
    if (counter <= 4) {
      feedSamples.push(`  ${email}: /api/calendar/feed.ics?token=${rawToken}`);
    }
  }
  logger.info(
    `Demo seed: calendar tokens inserted. Sample feed URLs:\n${feedSamples.join('\n')}`
  );
};

// ── Requests and on-call ──────────────────────────────────────────────────────

/** What the loans and exceptions of the demo are about. */
interface RequestContext {
  operationsUnitId: number;
  emergencyUnitId: number;
  icuId: number;
  triagePolicyId: number;
}

/**
 * Every request of the demo, pending and decided, and the on-call duties. Runs
 * after the commit: the services read through a pool of their own.
 */
const createRequests = async (
  deptIds: Map<string, number>,
  userIds: Map<string, number>,
  { operationsUnitId, emergencyUnitId, icuId, triagePolicyId }: RequestContext
): Promise<void> => {
  const user = (name: string): number => userIds.get(`${name}@demo.staffscheduler.local`)!;
  const [admin, emergencyManager, surgeryManager] = [user('admin'), user('emergency.manager'), user('surgery.manager')];
  const pool = mysql.createPool(dbConfig);
  // The services announce in the background; the pool may close only after that.
  const announcements: Array<Promise<unknown>> = [];
  const { notifyAsync } = NotificationService.prototype;
  NotificationService.prototype.notifyAsync = function (input) {
    announcements.push(this.notify(input));
  };
  try {
    const timeOff = new TimeOffService(pool);
    const askTimeOff = async (name: string, type: 'vacation' | 'sick' | 'personal', from: number, to: number, reason: string) =>
      (await timeOff.create({ userId: user(name), type, startDate: dateOffset(from), endDate: dateOffset(to), reason })).id;
    await askTimeOff('emp01', 'vacation', 10, 14, '[DEMO] Family trip');
    await askTimeOff('emp05', 'personal', 5, 5, '[DEMO] Personal appointment');
    await timeOff.approve(await askTimeOff('emp02', 'sick', 0, 2, '[DEMO] Flu'), emergencyManager, '[DEMO] Approved');
    await timeOff.approve(await askTimeOff('emp07', 'vacation', 20, 27, '[DEMO] Summer holiday'), surgeryManager, '[DEMO] Approved');
    await timeOff.reject(await askTimeOff('ops004', 'personal', 20, 20, '[DEMO] Personal day'), user('ops001'), '[DEMO] Coverage unavailable');

    // Asked by the administrator: the head of the receiving unit would approve their own request.
    const loans = new EmployeeLoanService(pool);
    const askLoan = async (name: string, toOrgUnitId: number, from: number, to: number, reason: string) =>
      (await loans.create({
        userId: user(name), fromOrgUnitId: operationsUnitId, toOrgUnitId,
        startDate: dateOffset(from), endDate: dateOffset(to), reason, requestedBy: admin,
      })).id;
    await askLoan('ops003', emergencyUnitId, 2, 5, '[DEMO] Awaiting approval');
    await loans.approve(await askLoan('ops002', icuId, 0, 7, '[DEMO] Cover ICU peak'), emergencyManager, '[DEMO] Approved');

    /** The holder's first assignment more than `after` days ahead, on a day the other person is off. */
    const comingShift = async (holder: string, other: string, after: number): Promise<number> => {
      const [rows] = await pool.execute<mysql.RowDataPacket[]>(
        `SELECT sa.id FROM shift_assignments sa
           JOIN shifts s ON s.id = sa.shift_id
           JOIN schedules sc ON sc.id = s.schedule_id
          WHERE sa.user_id = ? AND sc.status = 'published' AND s.date > ?
            AND s.date NOT IN (SELECT o.date FROM shift_assignments oa JOIN shifts o ON o.id = oa.shift_id
                                WHERE oa.user_id = ?)
          ORDER BY s.date LIMIT 1`,
        [user(holder), dateOffset(after), user(other)]
      );
      return rows[0].id as number;
    };

    // Each swap in a week of its own. These two are off on different days, and have no other department or limit.
    const swaps = new ShiftSwapService(pool);
    const askSwap = async (after: number, notes: string): Promise<number> => {
      const { id } = await swaps.create({
        requesterUserId: user('emp10'),
        requesterAssignmentId: await comingShift('emp10', 'emp22', after),
        targetAssignmentId: await comingShift('emp22', 'emp10', after),
        notes,
      });
      await swaps.respondAsTarget(id, user('emp22'), true);
      return id;
    };
    await swaps.approve(await askSwap(0, '[DEMO] Dentist appointment'), surgeryManager, '[DEMO] Approved');
    await swaps.decline(await askSwap(7, '[DEMO] Concert'), surgeryManager, '[DEMO] Coverage insufficient');
    await askSwap(14, '[DEMO] Need to swap for a family event');

    const exceptions = new PolicyExceptionService(pool);
    // Two coming nights the policy keeps from a nurse without the skill.
    const [nights] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT s.id FROM shifts s
         JOIN schedules sc ON sc.id = s.schedule_id
         JOIN shift_templates st ON st.id = s.template_id
        WHERE st.name = 'Emergency Night' AND sc.status = 'published' AND s.date > ?
        ORDER BY s.date LIMIT 2`,
      [dateOffset(0)]
    );
    const askException = async (night: number, reason: string): Promise<number> =>
      (await exceptions.create({
        policyId: triagePolicyId, shiftId: nights[night].id, userId: user('emp04'), reason, requestedByUserId: emergencyManager,
      })).id;
    await exceptions.approve(await askException(0, '[DEMO] Cover a sick colleague'), admin, '[DEMO] Approved');
    await askException(1, '[DEMO] Cover one-off urgent shift');

    const onCall = new OnCallService(pool);
    for (const daysFromNow of [0, 1, 2, 3]) {
      const { id } = await onCall.createPeriod({
        departmentId: deptIds.get('Emergency')!, date: dateOffset(daysFromNow),
        startTime: '20:00', endTime: '07:00', notes: '[DEMO] Overnight on-call',
      });
      if (daysFromNow > 1) continue;
      // Someone of the department who neither works that night nor is away.
      const [free] = await pool.execute<mysql.RowDataPacket[]>(
        `SELECT u.id FROM on_call_periods s
           JOIN user_departments ud ON ud.department_id = s.department_id
           JOIN users u ON u.id = ud.user_id AND u.is_active
          WHERE s.id = ? AND NOT ${ABSENT_SQL}
            AND NOT EXISTS (SELECT 1 FROM shift_assignments sa JOIN shifts w ON w.id = sa.shift_id
                             WHERE sa.user_id = u.id AND w.date = s.date
                               AND (w.end_time > s.start_time OR w.end_time <= w.start_time))
          ORDER BY u.id LIMIT 1`,
        [id]
      );
      await onCall.assign(id, free[0].id as number, admin);
    }

    // The mornings of the last three days; those of yesterday still wait for approval.
    const attendance = new AttendanceService(pool);
    for (const daysAgo of [3, 2, 1]) {
      const day = dateOffset(-daysAgo);
      const [worked] = await pool.execute<mysql.RowDataPacket[]>(
        `SELECT sa.user_id FROM shift_assignments sa
           JOIN shifts s ON s.id = sa.shift_id
           JOIN shift_templates st ON st.id = s.template_id
          WHERE st.name = 'Emergency Morning' AND s.date = ? AND sa.status <> 'cancelled' AND sa.user_id <> ?`,
        [day, emergencyManager]
      );
      for (const { user_id: userId } of worked) {
        const { id } = await attendance.add(userId, emergencyManager, {
          clockIn: new Date(`${day}T07:00`), clockOut: new Date(`${day}T15:10`), reason: '[DEMO] Punched on paper',
        });
        if (daysAgo > 1) await attendance.approve(id, emergencyManager);
      }
    }
    logger.info('Demo seed: requests, on-call duties and attendance created.');
  } finally {
    await Promise.allSettled(announcements);
    NotificationService.prototype.notifyAsync = notifyAsync;
    await pool.end();
  }
};

// ── Demo mode marker ──────────────────────────────────────────────────────────

const writeDemoModeMarker = async (conn: mysql.Connection): Promise<void> => {
  await conn.execute(
    `INSERT INTO system_settings
       (category, \`key\`, value, type, default_value, description, is_editable)
     VALUES ('runtime', 'mode', 'demo', 'string', 'production', 'Application runtime mode', 0)
     ON DUPLICATE KEY UPDATE value = VALUES(value)`
  );
};

// ── Entry point ───────────────────────────────────────────────────────────────

export async function seedDemo(): Promise<void> {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as DemoFixture;
  logger.info('Seeding demo dataset…');
  logger.info(`Demo password for every seeded account: ${DEMO_PASSWORD}`);

  const conn = await mysql.createConnection({ ...dbConfig, multipleStatements: false });
  let deptIds: Map<string, number>;
  let userIds: Map<string, number>;
  let requestContext: RequestContext;
  try {
    await conn.beginTransaction();

    await wipeAll(conn);
    // The dataset includes on-call periods, loans and exceptions, so the demo shows every module.
    await conn.query('UPDATE modules SET is_enabled = TRUE');

    const roleIds     = await loadRoleIds(conn);
    deptIds           = await insertDepartments(conn, fixture);
    const skillIds    = await insertSkills(conn, fixture);
    userIds           = await insertUsers(conn, fixture, deptIds, skillIds, roleIds);
    await insertBulkOperationsDepartment(conn, deptIds, skillIds, userIds, roleIds);
    const templateIds = await insertShiftTemplates(conn, fixture, deptIds, skillIds);
    const planned     = await insertAllSchedules(conn, fixture, deptIds, templateIds, userIds, 'admin@demo.staffscheduler.local');
    await insertUnavailability(conn, fixture, userIds);
    await insertPreferences(conn, fixture, userIds);
    requestContext    = await insertOrgTreeAndPolicies(conn, deptIds, userIds, templateIds, skillIds);
    await insertAssignments(conn, planned, userIds.get('admin@demo.staffscheduler.local')!);
    await insertCustomFields(conn, fixture, userIds);
    await insertDelegations(conn, fixture, userIds);
    await insertCalendarTokens(conn, userIds);
    await writeDemoModeMarker(conn);

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    await conn.end();
  }

  await createRequests(deptIds, userIds, requestContext);
  logger.info('Demo seed completed successfully.');
  logger.info(`Sign in: admin@demo.staffscheduler.local / ${DEMO_PASSWORD}`);
}

if (require.main === module) {
  seedDemo()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('Demo seed failed', err);
      process.exit(1);
    });
}
