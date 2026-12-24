/**
 * Authorization matrix suite (#909) — every mounted operation against the real
 * app and a real MySQL, for each kind of caller.
 *
 * What it proves, and how:
 *
 *  1. COMPLETENESS. The operation list is the OpenAPI spec (which must hold
 *     every mounted operation) cross-checked against the Express router tree:
 *     every route the app mounts is reached by some declared operation, and
 *     every operation has an entry in `authorizationMatrix.ts`. A new route
 *     without an entry fails here.
 *  2. THE DECLARED GATE IS THE REAL ONE. Each operation's middleware chain is
 *     read off the router (`helpers/routeChain`) and must carry exactly the
 *     declared `requirePermission` codes and `authenticate` — and an operation
 *     carrying a scope guard must be declared `unit`.
 *  3. THE GATE WORKS. Every non-public operation answers 401 to an
 *     unauthenticated caller, and every permission-gated one answers 403 to a
 *     caller lacking the permission (an Employee, or a role-less account where
 *     the Employee holds it).
 *  4. SCOPE WORKS. Every `unit` operation is probed by a Manager scoped to unit
 *     A with unit B's ids — in the path AND in the body — and must answer 404
 *     (see AccessPolicy for why not 403). A delegatee holding Manager codes for
 *     unit A only is probed the same way (#814), list endpoints must not return
 *     unit B's rows, and the same calls on unit A's rows succeed, so the scope
 *     check is not simply refusing everything.
 *  5. OWNERSHIP AND HANDLER CHECKS WORK (#1049). Every self-service operation
 *     on an id refuses someone else's row, and every operation that decides
 *     inside its handler refuses a caller without the permission.
 *  6. EXPIRED ACCESS GIVES NOTHING (#1049). Several callers also hold expired
 *     grants and delegations wider than their live ones, so every probe above
 *     fails if one of those still counts.
 *
 * Run with: npm run test:integration (provisions and drops its own database).
 *
 * @author Luca Ostinelli
 */

const ITEST_DB = `${process.env.ITEST_DB_NAME || 'staff_scheduler_itest'}_authz`;
process.env.DB_NAME = ITEST_DB;
process.env.NODE_ENV = 'test';
// Redis is not this suite's subject; see api.integration.test.ts.
process.env.REDIS_ENABLED = 'false';

import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';
import request from 'supertest';
import type { Express } from 'express';
import { migrationUpSql } from '../helpers/schema';
import { allRoutes, resolveRoute } from '../helpers/routeChain';
import { AUTHORIZATION_MATRIX, CONSTANT_ENDPOINTS, EXTRA_OPERATIONS, AuthzRule } from './authorizationMatrix';

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
};
const PASSWORD = 'authz-password-123';
const API = '/api/v1';
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/**
 * `scopedAdmin` holds the Administrator role for unit A only: the prober for
 * permissions no Manager holds (e.g. `report.manage`): the scope binds every
 * code the same way. (`role.manage` is the one org-wide exception for account
 * writes — see UserAuthorityService.)
 */
type Principal = 'admin' | 'scopedAdmin' | 'scopedManager' | 'unscopedManager' | 'employee' | 'nobody' | 'delegatee';

/** Ids of the fixture rows; `A*` lie in the scoped manager's unit, `B*` outside it. */
interface Fixtures {
  unitA: number; unitA1: number; unitB: number;
  deptA: number; deptB: number;
  schedA: number; schedB: number;
  shiftA: number; shiftA2: number; shiftB: number;
  asgA: number; asgB: number;
  empA: number; empB: number; unassigned: number;
  toA: number; toB: number;
  attB: number; periodA: number; periodB: number; loanB: number; cpB: number; skill: number; swapA: number; swapAB: number;
  onCallA: number; onCallB: number; templateA: number; templateB: number; pairingAB: number; exceptionB: number;
  contractB: number;
  unassigned2: number;
  /** A department of unit A's subtree that the scoped manager neither heads nor belongs to. */
  deptA1: number;
  fenceB: number; kioskB: number; pairingA: number; exceptionA: number;
  attA: number; loanA: number; cpA: number; policyId: number;
  /** Days declared unavailable by `empA` and `empB`. */
  unavailableA: number; unavailableB: number;
  /** Rows of `empB`: a second assignment, an open offer of it, a notification, a feed token, a decision to take. */
  asgBSoon: number; offerB: number; noticeB: number; tokenB: number; approvalB: number;
  /** A revoked delegation given by the unscoped manager. */
  revokedDelegation: number;
  /** A person in no org unit whom no probe ever places. */
  loose: number;
  users: Record<Principal, number>;
}

interface Probe {
  as?: Principal;
  params?: Record<string, number | string>;
  body?: unknown;
  query?: Record<string, string | number>;
  /** Expected status; 404 unless stated. */
  status?: number;
  check?: (body: any) => void;
}

const D1 = '2031-03-03';
const D2 = '2031-03-30';
/** A day without shifts, so that recording an absence changes nothing the other probes use. */
const ABSENT = '2032-01-05';
const FENCE = { name: 'Fence', polygon: [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }] };

/**
 * Cross-unit probes: unit B's ids, as the Manager scoped to unit A. Every `unit`
 * entry of the matrix must appear here.
 */
const crossUnitProbes = (f: Fixtures): Record<string, Probe[]> => {
  const sched = (params: Record<string, number | string> = {}) => ({ params: { id: f.schedB, ...params } });
  const failedRow = { status: 207, check: (b: any) => expect(b.data.failed).toBe(1) };
  return {
    'POST /assignments': [
      { body: { shiftId: f.shiftB, userId: f.empA } },
      { body: { shiftId: f.shiftA2, userId: f.empB } },
    ],
    'POST /assignments/bulk': [{ body: { assignments: [{ shiftId: f.shiftB, userId: f.empA }] } }],
    'POST /assignments/batch': [
      { body: { assignments: [{ shiftId: f.shiftB, userId: f.empA }] }, ...failedRow },
      { body: { assignments: [{ shiftId: f.shiftA2, userId: f.empB }] }, ...failedRow },
    ],
    'GET /assignments/{id}': [{ params: { id: f.asgB } }],
    'PUT /assignments/{id}': [{ params: { id: f.asgB }, body: { notes: 'x' } }],
    'DELETE /assignments/{id}': [{ params: { id: f.asgB }, body: {} }],
    'PATCH /assignments/{id}/complete': [{ params: { id: f.asgB } }],
    'PATCH /assignments/{id}/confirm': [{ params: { id: f.asgB } }],
    'PATCH /assignments/{id}/decline': [{ params: { id: f.asgB } }],
    'GET /assignments/department/{departmentId}': [{ params: { departmentId: f.deptB } }],
    'GET /assignments/shift/{shiftId}': [{ params: { shiftId: f.shiftB } }],
    'GET /assignments/shift/{shiftId}/available-employees': [{ params: { shiftId: f.shiftB } }],
    'GET /assignments/user/{userId}': [{ params: { userId: f.empB } }],

    'POST /attendance': [{
      body: { userId: f.empB, clockIn: '2026-03-06T09:00:00Z', clockOut: '2026-03-06T17:00:00Z', reason: 'Forgot to punch' },
    }],
    'GET /attendance/{id}': [{ params: { id: f.attB } }],
    'POST /attendance/{id}/approve': [{ params: { id: f.attB }, body: {} }],
    'POST /attendance/{id}/reject': [{ params: { id: f.attB }, body: {} }],
    'POST /attendance/{id}/correct': [{
      params: { id: f.attB },
      body: { clockIn: '2026-03-05T09:00:00Z', clockOut: '2026-03-05T17:00:00Z', reason: 'Forgot to clock out' },
    }],
    'GET /attendance/cost-estimate': [{ query: { startDate: D1, endDate: D2, departmentId: f.deptB } }],
    'GET /attendance/timesheet': [{ query: { orgUnitId: f.unitB, startDate: D1, endDate: D2 } }],
    'POST /attendance/periods': [{ body: { orgUnitId: f.unitB, startDate: '2026-01-01', endDate: '2026-01-31' } }],
    'DELETE /attendance/periods/{id}': [{ params: { id: f.periodB } }],
    'GET /attendance/periods/{id}/export': [{ params: { id: f.periodB } }],

    'POST /cost-plans': [{ as: 'scopedAdmin', body: { departmentId: f.deptB, startDate: D1, endDate: D2, targetAmount: 10 } }],
    'GET /cost-plans/{id}': [{ params: { id: f.cpB } }],
    'PUT /cost-plans/{id}': [{ as: 'scopedAdmin', params: { id: f.cpB }, body: { targetAmount: 5 } }],
    'DELETE /cost-plans/{id}': [{ as: 'scopedAdmin', params: { id: f.cpB } }],

    'PUT /directory/users/{id}/fields': [{ params: { id: f.empB }, body: { fields: [{ key: 'k', value: 'v', isPublic: false }] } }],
    'DELETE /directory/users/{id}/fields/{key}': [{ params: { id: f.empB, key: 'k' } }],

    'POST /directory/import-vcard': [{
      body: { vcf: 'BEGIN:VCARD\nVERSION:4.0\nFN:N V\nEMAIL:authz-vcf@example.com\nEND:VCARD', orgUnitId: f.unitB, defaultPassword: 'longenough1' },
    }],

    'POST /employees': [
      { body: { email: 'authz-new@example.com', password: 'longenough1', firstName: 'N', lastName: 'E', departmentIds: [f.deptB] } },
      { body: { email: 'authz-new@example.com', password: 'longenough1', firstName: 'N', lastName: 'E', orgUnitId: f.unitB } },
    ],
    'POST /employees/batch': [
      {
        body: { employees: [{ email: 'authz-new2@example.com', password: 'longenough1', firstName: 'N', lastName: 'E', departmentIds: [f.deptB] }] },
        ...failedRow,
      },
      {
        body: { employees: [{ email: 'authz-new2@example.com', password: 'longenough1', firstName: 'N', lastName: 'E', orgUnitId: f.unitB }] },
        ...failedRow,
      },
    ],
    'GET /employees/{id}': [{ params: { id: f.empB } }],
    'PUT /employees/{id}': [
      { params: { id: f.empB }, body: { firstName: 'Moved' } },
      { params: { id: f.empA }, body: { departmentIds: [f.deptA, f.deptB] } },
    ],
    'DELETE /employees/{id}': [{ params: { id: f.empB } }],
    'GET /employees/{id}/skills': [{ params: { id: f.empB } }],
    'POST /employees/{id}/skills': [{ params: { id: f.empB }, body: { skillId: f.skill, proficiencyLevel: 3 } }],
    'DELETE /employees/{id}/skills/{skillId}': [{ params: { id: f.empB, skillId: f.skill } }],
    'GET /employees/department/{departmentId}': [{ params: { departmentId: f.deptB } }],

    'POST /org/loans': [
      { body: { userId: f.empB, fromOrgUnitId: f.unitB, toOrgUnitId: f.unitA, startDate: D1, endDate: D2 } },
      { body: { userId: f.empB, fromOrgUnitId: f.unitA, toOrgUnitId: f.unitA1, startDate: D1, endDate: D2 } },
      // A person in no unit is not the caller's to lend (round-3 review).
      { body: { userId: f.loose, fromOrgUnitId: f.unitA, toOrgUnitId: f.unitA1, startDate: D1, endDate: D2 } },
      // The lent person must belong to the lending unit: empA is in A, not A1.
      { body: { userId: f.empA, fromOrgUnitId: f.unitA1, toOrgUnitId: f.unitA, startDate: D1, endDate: D2 }, status: 400 },
    ],
    'POST /org/loans/{id}/approve': [{ params: { id: f.loanB }, body: {} }],
    'POST /org/loans/{id}/reject': [{ params: { id: f.loanB }, body: {} }],
    'POST /org/loans/{id}/cancel': [
      { params: { id: f.loanB } },
      // The administrator requested this loan, and withdrawing a pending one is theirs alone.
      { as: 'unscopedManager', params: { id: f.loanB }, status: 403 },
    ],
    'POST /org/units/{id}/members': [
      { params: { id: f.unitB }, body: { userId: f.empA } },
      // Pulling another unit's person into one's own unit (#813 review).
      { params: { id: f.unitA }, body: { userId: f.empB } },
    ],
    'DELETE /org/units/{id}/members/{userId}': [{ params: { id: f.unitB, userId: f.empB } }],
    'PATCH /org/units/{id}/members/{userId}/primary': [{ params: { id: f.unitB, userId: f.empB } }],

    'GET /reports/fairness/{scheduleId}': [{ params: { scheduleId: f.schedB } }],
    'GET /reports/fairness/{scheduleId}/export': [{ params: { scheduleId: f.schedB } }],
    'GET /reports/hours-worked': [{ query: { startDate: D1, endDate: D2, departmentId: f.deptB } }],
    'GET /reports/hours-worked/export': [{ query: { startDate: D1, endDate: D2, departmentId: f.deptB } }],

    'POST /schedules': [
      { body: { name: 'X', startDate: D1, endDate: D2, departmentId: f.deptB } },
      { body: { name: 'X', startDate: D1, endDate: D2, departmentId: f.deptA, previousScheduleId: f.schedB } },
    ],
    'GET /schedules/{id}': [sched()],
    'PUT /schedules/{id}': [
      { ...sched(), body: { name: 'Y' } },
    ],
    'DELETE /schedules/{id}': [sched()],
    'PATCH /schedules/{id}/archive': [sched()],
    'POST /schedules/{id}/duplicate': [{ ...sched(), body: { name: 'Copy', startDate: D1, endDate: D2 } }],
    'POST /schedules/{id}/generate': [sched()],
    'GET /schedules/{id}/optimization': [sched()],
    'DELETE /schedules/{id}/optimization': [sched()],
    'GET /schedules/{id}/predecessor-candidates': [sched()],
    'PATCH /schedules/{id}/publish': [{ ...sched(), body: {} }],
    'GET /schedules/{id}/replan-proposals': [sched()],
    'POST /schedules/{id}/replan-proposals/{proposalId}/apply': [{ ...sched({ proposalId: 1 }), body: {} }],
    'POST /schedules/{id}/replan-proposals/{proposalId}/reject': [{ ...sched({ proposalId: 1 }), body: {} }],
    'GET /schedules/{id}/shifts': [sched()],
    'GET /schedules/{id}/soft-rule-breaches': [sched()],
    'POST /schedules/{id}/shifts/from-template': [
      { ...sched(), body: { templateId: f.templateA, startDate: D1, endDate: D2, daysOfWeek: [1] } },
      { params: { id: f.schedA }, body: { templateId: f.templateB, startDate: D1, endDate: D2, daysOfWeek: [1] } },
    ],
    'GET /schedules/department/{departmentId}': [{ params: { departmentId: f.deptB } }],
    'GET /schedules/user/{userId}': [{ params: { userId: f.empB } }],

    'POST /shifts': [
      { body: { scheduleId: f.schedB, departmentId: f.deptA, date: D1, startTime: '09:00', endTime: '17:00', minStaff: 1, maxStaff: 2 } },
      { body: { scheduleId: f.schedA, departmentId: f.deptB, date: D1, startTime: '09:00', endTime: '17:00', minStaff: 1, maxStaff: 2 } },
    ],
    'GET /shifts/{id}': [{ params: { id: f.shiftB } }],
    'PUT /shifts/{id}': [{ params: { id: f.shiftB }, body: { notes: 'x' } }],
    'DELETE /shifts/{id}': [{ params: { id: f.shiftB } }],
    'GET /shifts/department/{departmentId}': [{ params: { departmentId: f.deptB } }],
    'GET /shifts/schedule/{scheduleId}': [{ params: { scheduleId: f.schedB } }],
    'GET /shifts/staffing-suggestion': [{ query: { departmentId: f.deptB, date: D1, startTime: '09:00', endTime: '17:00' } }],

    'POST /time-off': [
      { body: { userId: f.empB, startDate: ABSENT, endDate: ABSENT, type: 'sick' } },
      { as: 'employee', body: { userId: f.empB, startDate: ABSENT, endDate: ABSENT, type: 'sick' }, status: 403 },
      { as: 'delegatee', body: { userId: f.empB, startDate: ABSENT, endDate: ABSENT, type: 'sick' } },
    ],
    'GET /time-off/leave': [{ query: { userId: f.empB, startDate: D1, endDate: D1 } }],
    'GET /time-off/{id}': [{ params: { id: f.toB } }],
    'DELETE /time-off/unavailability/{id}': [{ params: { id: f.unavailableB } }],
    'POST /time-off/{id}/approve': [{ params: { id: f.toB }, body: {} }],
    'POST /time-off/{id}/reject': [{ params: { id: f.toB }, body: {} }],

    'PUT /users/{id}': [
      { params: { id: f.empB }, body: { firstName: 'Moved' } },
      { params: { id: f.empA }, body: { departmentIds: [f.deptA, f.deptB] } },
    ],
    'DELETE /users/{id}': [{ params: { id: f.empB } }],
    'POST /users/{id}/password-link': [{ params: { id: f.empB } }],
    'POST /users': [
      { body: { email: 'authz-new3@example.com', password: 'longenough1', firstName: 'N', lastName: 'U', departmentIds: [f.deptB] } },
      { body: { email: 'authz-new3@example.com', password: 'longenough1', firstName: 'N', lastName: 'U', orgUnitId: f.unitB } },
    ],
    'GET /users/{id}': [{ params: { id: f.empB } }],

    'POST /import/employees': [{
      body: { csv: 'email,firstName,lastName,role\nauthz-csv@example.com,N,C,Employee', orgUnitId: f.unitB, defaultPassword: 'longenough1' },
    }],

    // A CSV row naming another unit's schedule or department lands nothing.
    'POST /import/shifts': [
      { body: { csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${f.schedB},${f.deptA},${D1},09:00,17:00,1,2` } },
      { body: { csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${f.schedA},${f.deptB},${D1},09:00,17:00,1,2` } },
    ],

    'POST /departments': [
      { body: { name: 'Authz new B', orgUnitId: f.unitB } },
      // A department in no unit would be one the scoped manager could never reach again.
      { body: { name: 'Authz new none' } },
    ],
    'PUT /departments/{id}': [
      // Moving one's own department — and its schedules — into another unit.
      { params: { id: f.deptA }, body: { orgUnitId: f.unitB } },
      { params: { id: f.deptB }, body: { name: 'Renamed' } },
      { as: 'scopedAdmin', params: { id: f.deptB }, body: { name: 'Renamed' } },
    ],
    'GET /departments/{id}': [{ params: { id: f.deptB } }, { as: 'scopedAdmin', params: { id: f.deptB } }],
    'GET /departments/{id}/stats': [{ params: { id: f.deptB } }],
    'GET /departments/{id}/geofences': [{ params: { id: f.deptB } }],
    'POST /departments/{id}/geofences': [{ params: { id: f.deptB }, body: FENCE }],
    // The second probe names a fence (or kiosk) of B under one's own department.
    'PUT /departments/{id}/geofences/{geofenceId}': [
      { params: { id: f.deptB, geofenceId: f.fenceB }, body: { name: 'x' } },
      { params: { id: f.deptA, geofenceId: f.fenceB }, body: { name: 'x' } },
      { params: { id: f.deptA, geofenceId: f.fenceB }, body: {} },
    ],
    'DELETE /departments/{id}/geofences/{geofenceId}': [
      { params: { id: f.deptB, geofenceId: f.fenceB } },
      { params: { id: f.deptA, geofenceId: f.fenceB } },
    ],
    'GET /departments/{id}/kiosks': [{ params: { id: f.deptB } }],
    'POST /departments/{id}/kiosks': [{ params: { id: f.deptB }, body: { name: 'Tablet' } }],
    'DELETE /departments/{id}/kiosks/{kioskId}': [
      { params: { id: f.deptB, kioskId: f.kioskB } },
      { params: { id: f.deptA, kioskId: f.kioskB } },
    ],
    'DELETE /departments/{id}': [{ as: 'scopedAdmin', params: { id: f.deptB } }],
    'POST /departments/{id}/users': [
      { params: { id: f.deptA }, body: { userId: f.empB } },
      { as: 'scopedAdmin', params: { id: f.deptB }, body: { userId: f.empA } },
    ],
    'DELETE /departments/{id}/users/{userId}': [{ as: 'scopedAdmin', params: { id: f.deptB, userId: f.empB } }],

    'GET /shift-swap/{id}': [{ params: { id: f.swapAB } }],
    // Approving a swap rewrites both assignments, so both must be the approver's.
    'POST /shift-swap/{id}/approve': [{ params: { id: f.swapAB }, body: {} }],
    'POST /shift-swap/{id}/decline': [{ params: { id: f.swapAB }, body: {} }],
    'POST /shift-swap/open/{id}/claim': [{ params: { id: f.offerB }, body: { assignmentId: f.asgB } }],

    'GET /directory/users/{id}': [{ params: { id: f.empB } }],
    'GET /directory/users/{id}/vcard': [{ params: { id: f.empB } }],
    // One person of B in the list refuses the whole export.
    'GET /directory/vcard.vcf': [{ query: { ids: `${f.empA},${f.empB}` } }],
    'GET /org/authority/{userId}': [{ params: { userId: f.empB } }],
    'GET /org/history/{userId}': [{ params: { userId: f.empB }, query: { asOf: '2026-06-01' } }],
    'GET /org/manager-chain/{userId}': [{ params: { userId: f.empB } }],
    'GET /skill-gap': [{ query: { departmentId: f.deptB, start: D1, end: D2 } }],
    'POST /policies/validate/assignment': [
      { body: { shiftId: f.shiftB, userId: f.empA } },
      { body: { shiftId: f.shiftA2, userId: f.empB } },
    ],
    'GET /org/units/{id}/members': [{ params: { id: f.unitB } }],
    'GET /org/units/{id}/members/detailed': [{ params: { id: f.unitB } }],

    // On-call periods, templates, contracts, preferences and pairings belong to
    // a department or a person, and their writes are scoped (#813 review).
    'POST /on-call/periods': [
      { body: { departmentId: f.deptB, date: D1, startTime: '20:00', endTime: '23:00' } },
      { body: { departmentId: f.deptA, scheduleId: f.schedB, date: D1, startTime: '20:00', endTime: '23:00' } },
    ],
    'GET /on-call/periods/{id}': [{ params: { id: f.onCallB } }],
    'PUT /on-call/periods/{id}': [{ params: { id: f.onCallB }, body: { notes: 'x' } }],
    'DELETE /on-call/periods/{id}': [{ params: { id: f.onCallB } }],
    'GET /on-call/periods/{id}/assignments': [{ params: { id: f.onCallB } }],
    'POST /on-call/periods/{id}/assign': [{ params: { id: f.onCallB }, body: { userId: f.empA } }],
    'DELETE /on-call/periods/{id}/assign/{userId}': [{ params: { id: f.onCallB, userId: f.empB } }],
    'POST /shifts/templates': [{ body: { name: 'T', departmentId: f.deptB, startTime: '09:00', endTime: '17:00', minStaff: 1, maxStaff: 2 } }],
    'GET /shifts/templates/{id}': [{ params: { id: f.templateB } }],
    'PUT /shifts/templates/{id}': [{ params: { id: f.templateB }, body: { name: 'Renamed' } }],
    'DELETE /shifts/templates/{id}': [{ params: { id: f.templateB } }],
    'GET /employment-contracts/users/{userId}': [{ params: { userId: f.empB } }],
    'POST /employment-contracts/users/{userId}': [{ params: { userId: f.empB }, body: { contractId: 1, effectiveFrom: D1 } }],
    'GET /employment-contracts/users/{userId}/leave': [{ params: { userId: f.empB } }],
    'PUT /employment-contracts/users/{userId}/leave': [{ params: { userId: f.empB }, body: { year: 2031, days: 25 } }],
    'PUT /employment-contracts/users/{userId}/{id}': [
      { params: { userId: f.empB, id: f.contractB }, body: { contractId: 1, effectiveFrom: D1 } },
    ],
    'DELETE /employment-contracts/users/{userId}/{id}': [{ params: { userId: f.empB, id: f.contractB } }],
    'GET /preferences/{userId}': [{ params: { userId: f.empB } }],
    'PUT /preferences/{userId}': [{ params: { userId: f.empB }, body: { maxHoursPerWeek: 10 } }],
    'POST /employee-pairings': [{ body: { userId: f.empA, otherUserId: f.empB, kind: 'apart' } }],
    // A pairing with one side in unit A is still not unit A's alone.
    'GET /employee-pairings/{id}': [{ params: { id: f.pairingAB } }],
    'PUT /employee-pairings/{id}': [{ params: { id: f.pairingAB }, body: { reason: 'x' } }],
    'DELETE /employee-pairings/{id}': [{ params: { id: f.pairingAB } }],
    'POST /policies/exceptions': [
      { body: { policyId: f.policyId, shiftId: f.shiftA, userId: f.empB } },
      { body: { policyId: f.policyId, shiftId: f.shiftB, userId: f.empA } },
    ],
    'POST /policies/exceptions/{id}/approve': [{ params: { id: f.exceptionB }, body: {} }],
    'POST /policies/exceptions/{id}/reject': [{ params: { id: f.exceptionB }, body: {} }],
  };
};

/**
 * A person in NO org unit, named in a write by the scoped manager about an
 * otherwise in-unit row: reachable only by unscoped callers (round-3 review).
 * Only account creation and placement opt in; these must all refuse.
 */
const unassignedPersonProbes = (f: Fixtures): Array<[string, Probe]> => [
  ['PUT /preferences/{userId}', { params: { userId: f.loose }, body: { maxHoursPerWeek: 10 } }],
  ['POST /employment-contracts/users/{userId}', { params: { userId: f.loose }, body: { contractId: 1, effectiveFrom: D1 } }],
  ['POST /employees/{id}/skills', { params: { id: f.loose }, body: { skillId: f.skill, proficiencyLevel: 3 } }],
  ['POST /on-call/periods/{id}/assign', { params: { id: f.onCallA }, body: { userId: f.loose } }],
  ['POST /assignments', { body: { shiftId: f.shiftA2, userId: f.loose } }],
  ['POST /time-off', { body: { userId: f.loose, startDate: ABSENT, endDate: ABSENT } }],
  ['PUT /employment-contracts/users/{userId}/leave', { params: { userId: f.loose }, body: { year: 2031, days: 25 } }],
  ['POST /employee-pairings', { body: { userId: f.empA, otherUserId: f.loose, kind: 'requires' } }],
  ['GET /employees/{id}', { params: { id: f.loose } }],
];

/**
 * Someone else's row, for every self-service operation that takes its id: 403
 * unless stated. The prober is the administrator where possible, since no
 * permission may stand in for ownership.
 */
const foreignOwnerProbes = (f: Fixtures): Record<string, Probe> => {
  const approval = { params: { id: f.approvalB } };
  return {
    'GET /assignments/{id}/swap-candidates': { params: { id: f.asgB } },
    'POST /attendance/{id}/clock-out': { params: { id: f.attB } },
    'DELETE /calendar/tokens/{id}': { params: { id: f.tokenB }, status: 404 },
    'DELETE /delegations/{id}': { params: { id: f.revokedDelegation } },
    'PATCH /notifications/{id}/read': { params: { id: f.noticeB }, status: 404 },
    'POST /pending-approvals/{id}/approve': approval,
    'POST /pending-approvals/{id}/reject': approval,
    'POST /pending-approvals/{id}/keep': approval,
    'POST /pending-approvals/{id}/delegate': { ...approval, body: { targetUserId: f.empB } },
    'POST /pending-approvals/{id}/open-to-structure': approval,
    'GET /pending-approvals/{id}/chain': approval,
    'POST /policies/exceptions/{id}/cancel': { params: { id: f.exceptionB } },
    // The employee, because a requester without a primary unit gets the same 409.
    'POST /shift-swap': { as: 'employee', body: { requesterAssignmentId: f.asgB, targetAssignmentId: f.asgBSoon }, status: 409 },
    'POST /shift-swap/{id}/cancel': { params: { id: f.swapAB } },
    'POST /shift-swap/{id}/respond': { params: { id: f.swapAB }, body: { accepted: true } },
    'POST /shift-swap/open': { body: { assignmentId: f.asgB }, status: 409 },
    'POST /shift-swap/open/{id}/cancel': { params: { id: f.offerB } },
    'POST /shifts/{id}/take': { params: { id: f.shiftB }, status: 404 },
    'POST /time-off/{id}/cancel': { params: { id: f.toB } },
  };
};

/**
 * Operations whose permission is checked past the route's `requirePermission`,
 * as a caller who holds none of the codes and does not own the row: 403 unless
 * stated.
 */
const handlerGateProbes = (f: Fixtures): Record<string, Probe> => {
  const dept = (params: Record<string, number> = {}) => ({ params: { id: f.deptA, ...params } });
  const person = { params: { userId: f.empA } };
  // A Manager holds policy.manage but not settings.manage, and did not impose this one.
  const policy: Probe = { as: 'unscopedManager', params: { id: f.policyId } };
  const setting = { params: { category: 'general', key: 'currency' } };
  return {
    'GET /assignments/{id}': { params: { id: f.asgB } },
    'PATCH /assignments/{id}/confirm': { params: { id: f.asgB } },
    'PATCH /assignments/{id}/decline': { params: { id: f.asgB } },
    'GET /assignments/user/{userId}': person,
    'GET /attendance/{id}': { params: { id: f.attA } },
    // A department the caller may not see looks missing.
    'GET /departments/{id}': { ...dept(), status: 404 },
    'GET /departments/{id}/stats': { ...dept(), status: 404 },
    'PUT /departments/{id}': { ...dept(), body: { description: 'x' } },
    'DELETE /departments/{id}': dept(),
    'GET /departments/{id}/geofences': dept(),
    'POST /departments/{id}/geofences': { ...dept(), body: FENCE },
    'PUT /departments/{id}/geofences/{geofenceId}': { ...dept({ geofenceId: f.fenceB }), body: { name: 'x' } },
    'DELETE /departments/{id}/geofences/{geofenceId}': dept({ geofenceId: f.fenceB }),
    'GET /departments/{id}/kiosks': dept(),
    'POST /departments/{id}/kiosks': { ...dept(), body: { name: 'Tablet' } },
    'DELETE /departments/{id}/kiosks/{kioskId}': dept({ kioskId: f.kioskB }),
    'POST /departments/{id}/users': { ...dept(), body: { userId: f.empA } },
    'DELETE /departments/{id}/users/{userId}': dept({ userId: f.empA }),
    'GET /org/authority/{userId}': person,
    'GET /org/history/{userId}': { ...person, query: { asOf: '2026-06-01' } },
    'GET /org/manager-chain/{userId}': person,
    'POST /org/loans/{id}/cancel': { params: { id: f.loanA } },
    'PUT /policies/{id}': { ...policy, body: { description: 'x' } },
    'DELETE /policies/{id}': policy,
    'POST /policies/exceptions': { body: { policyId: f.policyId, shiftId: f.shiftA, userId: f.empA } },
    'GET /schedules/user/{userId}': person,
    'PUT /settings/{category}/{key}': { ...setting, body: { value: 'EUR' } },
    'POST /settings/{category}/{key}/reset': setting,
    'PUT /settings/currency': { body: { currency: 'EUR' } },
    'GET /shift-swap/{id}': { params: { id: f.swapA } },
    'POST /shift-swap/open/{id}/claim': { params: { id: f.offerB }, body: { assignmentId: f.asgB }, status: 404 },
    'POST /time-off': { body: { userId: f.empA, startDate: ABSENT, endDate: ABSENT, type: 'sick' } },
    'GET /time-off/leave': { query: { userId: f.empA, startDate: D1, endDate: D1 } },
    'GET /time-off/{id}': { params: { id: f.toA } },
    'GET /directory/users/{id}/vcard': { params: { id: f.empA } },
    'DELETE /time-off/unavailability/{id}': { params: { id: f.unavailableA } },
    'GET /users/{id}': { params: { id: f.empA } },
    'PUT /users/{id}': { params: { id: f.empA }, body: { firstName: 'Moved' } },
    'DELETE /users/{id}': { params: { id: f.empA } },
  };
};

/**
 * Delegations of codes that act organization-wide cannot be bounded by a unit,
 * so a scoped one is refused (#814 review): `role.manage` "for ward A" would
 * still assign any role to anyone.
 */
const UNSCOPABLE_DELEGATION_CODES = ['role.manage', 'settings.manage', 'audit.read'];

/** The delegatee holds Manager codes for unit A only, through a delegation (#814). */
const delegateeProbes = (f: Fixtures): Array<[string, Probe]> => [
  ['GET /schedules/{id}', { params: { id: f.schedB } }],
  ['PUT /shifts/{id}', { params: { id: f.shiftB }, body: { notes: 'x' } }],
  ['POST /assignments', { body: { shiftId: f.shiftB, userId: f.empA } }],
  ['POST /time-off/{id}/approve', { params: { id: f.toB }, body: {} }],
  ['GET /schedules/{id}', { params: { id: f.schedA }, status: 200 }],
  ['GET /shifts/{id}', { params: { id: f.shiftA }, status: 200 }],
];

/** The same kind of calls on unit A's rows succeed: scope narrows, it does not refuse. */
const inUnitProbes = (f: Fixtures): Array<[string, Probe]> => [
  ['GET /schedules/{id}', { params: { id: f.schedA }, status: 200 }],
  ['GET /shifts/schedule/{scheduleId}', { params: { scheduleId: f.schedA }, status: 200 }],
  ['PUT /shifts/{id}', { params: { id: f.shiftA }, body: { notes: 'in unit' }, status: 200 }],
  ['POST /assignments', { body: { shiftId: f.shiftA2, userId: f.empA }, status: 201 }],
  ['GET /assignments/{id}', { params: { id: f.asgA }, status: 200 }],
  ['GET /employees/{id}', { params: { id: f.empA }, status: 200 }],
  ['GET /time-off/{id}', { params: { id: f.toA }, status: 200 }],
  ['GET /time-off/leave', { query: { userId: f.empA, startDate: D1, endDate: D1 }, status: 200 }],
  ['PUT /employment-contracts/users/{userId}/leave', { params: { userId: f.empA }, body: { year: 2031, days: 25 }, status: 200 }],
  ['POST /time-off', { body: { userId: f.empA, startDate: ABSENT, endDate: ABSENT, type: 'sick' }, status: 201 }],
  ['GET /shift-swap/{id}', { params: { id: f.swapA }, status: 200 }],
  ['GET /reports/hours-worked', { query: { startDate: D1, endDate: D2, departmentId: f.deptA }, status: 200 }],
  // A person who belongs nowhere may be placed in one's own unit.
  ['POST /org/units/{id}/members', { params: { id: f.unitA1 }, body: { userId: f.unassigned }, status: 201 }],
  ['POST /import/shifts', { body: { csv: `scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n${f.schedA},${f.deptA},${D1},10:00,12:00,1,2` }, status: 200 }],
  ['POST /users', { body: { email: 'authz-new4@example.com', password: 'longenough1', firstName: 'N', lastName: 'U', departmentIds: [f.deptA] }, status: 201 }],
  ['PUT /departments/{id}', { params: { id: f.deptA }, body: { description: 'in unit' }, status: 200 }],
  ['GET /users/{id}', { params: { id: f.empA }, status: 200 }],
  // The manager of a unit manages its departments without heading each one.
  ['GET /departments/{id}/stats', { params: { id: f.deptA1 }, status: 200 }],
  ['PUT /departments/{id}', { params: { id: f.deptA1 }, body: { description: 'in unit' }, status: 200 }],
  ['POST /departments/{id}/geofences', { params: { id: f.deptA1 }, body: FENCE, status: 201 }],
  ['GET /directory/vcard.vcf', { query: { ids: f.empA }, status: 200 }],
  ['GET /org/manager-chain/{userId}', { params: { userId: f.empA }, status: 200 }],
  ['GET /skill-gap', { query: { departmentId: f.deptA, start: D1, end: D2 }, status: 200 }],
  ['POST /policies/validate/assignment', { body: { shiftId: f.shiftA2, userId: f.empA }, status: 200 }],
  // An account in no unit — the one just created — is a scoped manager's to staff.
  ['POST /departments/{id}/users', { params: { id: f.deptA }, body: { userId: f.unassigned2 }, status: 201 }],
  ['PUT /employees/{id}', { params: { id: f.unassigned2 }, body: { position: 'Nurse' }, status: 200 }],
  ['PUT /on-call/periods/{id}', { params: { id: f.onCallA }, body: { notes: 'in unit' }, status: 200 }],
  ['PUT /shifts/templates/{id}', { params: { id: f.templateA }, body: { name: 'In unit' }, status: 200 }],
];

interface ListProbe {
  as?: Principal;
  query?: Record<string, string>;
  /** True when the response carries a unit-B row. */
  leaks: (res: request.Response) => boolean;
  /** True when it carries the unit-A row it should. Omitted only for `nobody`, who should see nothing. */
  has?: (res: request.Response) => boolean;
}

/**
 * Unit B markers in a response body: its schedule, department and person
 * (fixtures name people after their e-mail), or a violation code only B has.
 */
const B_MARKERS = ['Sched B', 'Dept B', 'authz-emp-b', 'AUTHZ_B'];
const textLeaks = (res: request.Response) => B_MARKERS.some((m) => (res.text ?? '').includes(m));
const idsOf = (res: request.Response, key = 'id'): number[] => (res.body?.data ?? []).map((r: any) => r[key]);
/** The ids in a CSV export; the time-off and attendance files name nobody. */
const csvIds = (res: request.Response): number[] =>
  (res.text ?? '').split(/\r?\n/).slice(1).filter(Boolean).map((line) => Number(line.split(',')[0]));

/** Someone without any permission, unit or row of their own: whatever a list shows them is a leak. */
const NOBODY: ListProbe = { as: 'nobody', leaks: (r) => idsOf(r).length > 0 };
const NOBODY_CSV: ListProbe = { as: 'nobody', leaks: (r) => csvIds(r).length > 0 };

/**
 * List and aggregate endpoints — every `filtered` operation of the matrix must
 * appear — as the scoped Manager unless stated: unit A's rows in, unit B's out.
 */
const listProbes = (f: Fixtures): Record<string, ListProbe[]> => {
  const range = { startDate: D1, endDate: D2 };
  return {
    'GET /schedules': [{ leaks: (r) => idsOf(r).includes(f.schedB), has: (r) => idsOf(r).includes(f.schedA) }],
    'GET /shifts': [{ leaks: (r) => idsOf(r).includes(f.shiftB), has: (r) => idsOf(r).includes(f.shiftA) }],
    'GET /shifts/export': [{ leaks: textLeaks, has: (r) => r.text.includes('Dept A') }],
    'GET /assignments': [{ leaks: (r) => idsOf(r).includes(f.asgB), has: (r) => idsOf(r).includes(f.asgA) }],
    'GET /assignments/export': [{ leaks: textLeaks, has: (r) => r.text.includes('authz-emp-a') }],
    'GET /employees': [{ leaks: (r) => idsOf(r).includes(f.empB), has: (r) => idsOf(r).includes(f.empA) }],
    'GET /employees/export': [{ leaks: textLeaks, has: (r) => r.text.includes('authz-emp-a') }],
    'GET /time-off': [{ leaks: (r) => idsOf(r).includes(f.toB), has: (r) => idsOf(r).includes(f.toA) }, NOBODY],
    'GET /time-off/unavailability': [
      { leaks: (r) => idsOf(r).includes(f.unavailableB), has: (r) => idsOf(r).includes(f.unavailableA) },
      NOBODY,
    ],
    'GET /shift-swap': [
      { leaks: (r) => idsOf(r).includes(f.swapAB), has: (r) => idsOf(r).includes(f.swapA) },
      // A party keeps seeing their own swap across units.
      { as: 'employee', leaks: () => false, has: (r) => idsOf(r).includes(f.swapAB) },
      NOBODY,
    ],
    'GET /time-off/export': [{ leaks: (r) => csvIds(r).includes(f.toB), has: (r) => csvIds(r).includes(f.toA) }, NOBODY_CSV],
    'GET /attendance': [{ leaks: (r) => idsOf(r).includes(f.attB), has: (r) => idsOf(r).includes(f.attA) }, NOBODY],
    'GET /attendance/export': [{ leaks: (r) => csvIds(r).includes(f.attB), has: (r) => csvIds(r).includes(f.attA) }, NOBODY_CSV],
    'GET /attendance/periods': [{ leaks: (r) => idsOf(r).includes(f.periodB), has: (r) => idsOf(r).includes(f.periodA) }],
    'GET /org/loans': [{ leaks: (r) => idsOf(r).includes(f.loanB), has: (r) => idsOf(r).includes(f.loanA) }, NOBODY],
    'GET /cost-plans': [{ leaks: (r) => idsOf(r).includes(f.cpB), has: (r) => idsOf(r).includes(f.cpA) }],
    'GET /reports/cost-by-department': [{
      query: range,
      leaks: (r) => idsOf(r, 'departmentId').includes(f.deptB),
      has: (r) => idsOf(r, 'departmentId').includes(f.deptA),
    }],
    'GET /reports/cost-by-department/export': [{ query: range, leaks: textLeaks, has: (r) => r.text.includes('Dept A') }],
    'GET /reports/attendance-anomalies': [{
      query: range,
      leaks: (r) => idsOf(r, 'attendanceRecordId').includes(f.attB),
      has: (r) => idsOf(r, 'attendanceRecordId').includes(f.attA),
    }],
    'GET /on-call/periods': [{ leaks: (r) => idsOf(r).includes(f.onCallB), has: (r) => idsOf(r).includes(f.onCallA) }],
    'GET /shifts/templates': [{ leaks: (r) => idsOf(r).includes(f.templateB), has: (r) => idsOf(r).includes(f.templateA) }],
    'GET /reports/compliance-violations-trend': [{ query: { startDate: '2031-03-01', endDate: '2031-03-31' }, leaks: textLeaks, has: (r) => r.text.includes('AUTHZ_A') }],
    'GET /departments': [
      { leaks: (r) => idsOf(r).includes(f.deptB), has: (r) => idsOf(r).includes(f.deptA) && idsOf(r).includes(f.deptA1) },
      { as: 'scopedAdmin', leaks: (r) => idsOf(r).includes(f.deptB), has: (r) => idsOf(r).includes(f.deptA) },
      // Someone who manages nothing sees the departments they belong to.
      { as: 'employee', leaks: (r) => idsOf(r).some((id) => id !== f.deptA), has: (r) => idsOf(r).includes(f.deptA) },
    ],
    'GET /employee-pairings': [{ leaks: (r) => idsOf(r).includes(f.pairingAB), has: (r) => idsOf(r).includes(f.pairingA) }],
    'GET /policies/exceptions': [{ leaks: (r) => idsOf(r).includes(f.exceptionB), has: (r) => idsOf(r).includes(f.exceptionA) }, NOBODY],
    'GET /users': [
      { leaks: (r) => idsOf(r).includes(f.empB), has: (r) => idsOf(r).includes(f.empA) },
      { as: 'scopedAdmin', leaks: (r) => idsOf(r).includes(f.empB), has: (r) => idsOf(r).includes(f.empA) },
      NOBODY,
    ],
    // Each department has a cost plan of 100 for the current month.
    'GET /dashboard/stats': [
      { leaks: textLeaks, has: (r) => r.body.data.monthlyCostByDepartment.some((d: { departmentId: number; target: number }) => d.departmentId === f.deptA && d.target === 100) },
      { as: 'nobody', leaks: (r) => r.body.data.totalEmployees > 0 || r.body.data.monthlyCostByDepartment !== null },
    ],
    'GET /dashboard/attention-items': [
      { leaks: textLeaks, has: (r) => r.text.includes('Dept A') },
      { as: 'nobody', leaks: (r) => r.text.includes('Dept ') },
    ],
    'GET /timeline': [
      { query: { from: '2031-03-01', to: '2031-03-31' }, leaks: textLeaks, has: (r) => r.text.includes('Dept A') },
      // Delegated timeline.read_all for unit A lifts the membership bound only there (#814 review).
      { as: 'delegatee', query: { from: '2031-03-01', to: '2031-03-31' }, leaks: textLeaks, has: (r) => r.text.includes('Dept A') },
    ],
  };
};

let admin: mysql.Connection;
let app: Express;
let closeAppPool: () => Promise<void>;
let f: Fixtures;
const cookies: Partial<Record<Principal, string>> = {};
let spec: { paths: Record<string, Record<string, unknown>> };
/** The `modules` table as the migrations leave it. */
let seededModules: Array<{ code: string; is_enabled: number }>;

const insert = async (sql: string, params: unknown[] = []): Promise<number> => {
  const [res] = await admin.query<mysql.ResultSetHeader>(sql, params);
  return res.insertId;
};

const createUser = async (email: string, unitId: number | null, role: string | null, scope: number | null = null): Promise<number> => {
  const hash = await bcrypt.hash(PASSWORD, 4);
  const id = await insert(
    `INSERT INTO users (email, password_hash, first_name, last_name, is_active, hourly_rate) VALUES (?, ?, 'Authz', ?, 1, 20)`,
    [email, hash, email]
  );
  if (unitId !== null) await insert('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [id, unitId]);
  if (role !== null) {
    await admin.query(
      `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id) SELECT ?, id, ? FROM roles WHERE name = ?`,
      [id, scope, role]
    );
  }
  return id;
};

const login = async (email: string): Promise<string> => {
  const res = await request(app).post(`${API}/auth/login`).send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  const setCookie = res.headers['set-cookie'] as unknown as string[];
  return setCookie.map((c) => c.split(';')[0]).join('; ');
};

const concretePath = (specPath: string, params: Record<string, number | string> = {}): string =>
  specPath.replace(/\{([^}]+)\}/g, (_m, name: string) => String(params[name] ?? 1));

const call = (as: Principal | null, op: string, probe: Probe = {}) => {
  const [method, specPath] = op.split(' ');
  let req = request(app)[method.toLowerCase() as 'get'](`${API}${concretePath(specPath, probe.params)}`);
  if (as) req = req.set('Cookie', cookies[as]!);
  if (probe.query) req = req.query(probe.query);
  if (method !== 'GET') req = req.send((probe.body ?? {}) as object);
  return req;
};

const specOperations = (): string[] =>
  Object.entries(spec.paths).flatMap(([p, ops]) =>
    Object.keys(ops).filter((m) => METHODS.includes(m)).map((m) => `${m.toUpperCase()} ${p}`)
  );

beforeAll(async () => {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${ITEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${ITEST_DB}\``);
  await admin.query(migrationUpSql());
  const [modules] = await admin.query<mysql.RowDataPacket[]>('SELECT code, is_enabled FROM modules');
  seededModules = modules as typeof seededModules;
  await admin.query('UPDATE modules SET is_enabled = TRUE');

  const unitA = await insert(`INSERT INTO org_units (name, is_active) VALUES ('Unit A', 1)`);
  const unitA1 = await insert(`INSERT INTO org_units (name, parent_id, is_active) VALUES ('Unit A1', ?, 1)`, [unitA]);
  const unitB = await insert(`INSERT INTO org_units (name, is_active) VALUES ('Unit B', 1)`);
  const unitC = await insert(`INSERT INTO org_units (name, is_active) VALUES ('Unit C', 1)`);
  const deptA = await insert(`INSERT INTO departments (name, is_active, org_unit_id) VALUES ('Dept A', 1, ?)`, [unitA]);
  const deptB = await insert(`INSERT INTO departments (name, is_active, org_unit_id) VALUES ('Dept B', 1, ?)`, [unitB]);

  const users: Record<Principal, number> = {
    admin: await createUser('authz-admin@example.com', null, 'Administrator'),
    scopedAdmin: await createUser('authz-admin-a@example.com', unitA, 'Administrator', unitA),
    scopedManager: await createUser('authz-mgr-a@example.com', unitA, 'Manager', unitA),
    unscopedManager: await createUser('authz-mgr-all@example.com', null, 'Manager'),
    employee: await createUser('authz-emp-a@example.com', unitA, 'Employee'),
    nobody: await createUser('authz-nobody@example.com', null, null),
    delegatee: await createUser('authz-delegatee@example.com', unitA, null),
  };
  const empA = users.employee;
  const empB = await createUser('authz-emp-b@example.com', unitB, 'Employee');
  const unassigned = await createUser('authz-unassigned@example.com', null, null);
  const unassigned2 = await createUser('authz-unassigned2@example.com', null, null);
  const loose = await createUser('authz-loose@example.com', null, null);
  await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?), (?, ?)', [empA, deptA, empB, deptB]);
  // The scoped manager runs department A, so the department routes' own
  // manager-of-this-department check passes and only scope is left to refuse.
  await admin.query('UPDATE departments SET manager_id = ? WHERE id = ?', [users.scopedManager, deptA]);
  await admin.query('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', [users.scopedManager, deptA]);

  const schedA = await insert(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by) VALUES ('Sched A', ?, ?, ?, 'draft', ?)`,
    [D1, D2, deptA, users.admin]
  );
  // Published, so that only its unit hides it.
  const schedB = await insert(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by) VALUES ('Sched B', ?, ?, ?, 'published', ?)`,
    [D1, D2, deptB, users.admin]
  );
  const shift = (sched: number, dept: number, date: string) => insert(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
     VALUES (?, ?, ?, '09:00:00', '17:00:00', 1, 3, 'open')`,
    [sched, dept, date]
  );
  const shiftA = await shift(schedA, deptA, '2031-03-05');
  const shiftA2 = await shift(schedA, deptA, '2031-03-12');
  const shiftB = await shift(schedB, deptB, '2031-03-05');
  const asgA = await insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`, [shiftA, empA]);
  const asgB = await insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`, [shiftB, empB]);
  // A unit-B shift within the calendar feed's window (which ends a year from today).
  const shiftBSoon = await insert(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
     VALUES (?, ?, CURDATE() + INTERVAL 2 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
    [schedB, deptB]
  );
  const asgBSoon = await insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`, [shiftBSoon, empB]);
  const shiftASoon = await insert(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
     VALUES (?, ?, CURDATE() + INTERVAL 2 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
    [schedA, deptA]
  );
  const asgASoon = await insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`, [shiftASoon, empA]);
  const toA = await insert(`INSERT INTO time_off_requests (user_id, start_date, end_date, type) VALUES (?, ?, ?, 'vacation')`, [empA, D1, D1]);
  const toB = await insert(`INSERT INTO time_off_requests (user_id, start_date, end_date, type) VALUES (?, ?, ?, 'vacation')`, [empB, D1, D1]);
  // Closed, or the employee could not clock in later.
  const attA = await insert(
    `INSERT INTO attendance_records (user_id, clock_in, clock_out, status) VALUES (?, '2031-03-05 09:00:00', '2031-03-05 17:00:00', 'pending')`,
    [empA]
  );
  const attB = await insert(`INSERT INTO attendance_records (user_id, clock_in, status) VALUES (?, '2031-03-05 09:00:00', 'pending')`, [empB]);
  const closedPeriod = (unitId: number) => insert(
    `INSERT INTO attendance_periods (org_unit_id, start_date, end_date) VALUES (?, '2026-02-01', '2026-02-28')`,
    [unitId]
  );
  const periodA = await closedPeriod(unitA);
  const periodB = await closedPeriod(unitB);
  const loan = (person: number, from: number, to: number) => insert(
    `INSERT INTO employee_loans (user_id, from_org_unit_id, to_org_unit_id, start_date, end_date, status, requested_by)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    [person, from, to, D1, D2, users.admin]
  );
  const loanA = await loan(empA, unitA, unitA1);
  const loanB = await loan(empB, unitC, unitB);
  const costPlan = (dept: number) => insert(
    `INSERT INTO cost_plans (department_id, start_date, end_date, target_amount, set_by_user_id) VALUES (?, ?, ?, 100, ?)`,
    [dept, D1, D2, users.admin]
  );
  const cpA = await costPlan(deptA);
  const cpB = await costPlan(deptB);
  for (const [dept, sched] of [[deptA, schedA], [deptB, schedB]]) {
    await insert(
      `INSERT INTO cost_plans (department_id, start_date, end_date, target_amount, set_by_user_id)
       VALUES (?, DATE_FORMAT(CURDATE(), '%Y-%m-01'), LAST_DAY(CURDATE()), 100, ?)`,
      [dept, users.admin]
    );
    // Nobody is assigned: an understaffed shift for the dashboard.
    await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, CURDATE() + INTERVAL 3 DAY, '09:00:00', '17:00:00', 1, 3, 'open')`,
      [sched, dept]
    );
  }
  const skill = await insert(`INSERT INTO skills (name) VALUES ('Authz skill')`);
  // A swap between unit A's and unit B's assignment, and a violation only B has.
  const onCall = (dept: number) => insert(
    `INSERT INTO on_call_periods (department_id, date, start_time, end_time) VALUES (?, ?, '20:00:00', '23:00:00')`,
    [dept, D1]
  );
  const onCallA = await onCall(deptA);
  const onCallB = await onCall(deptB);
  const template = (dept: number, name: string) => insert(
    `INSERT INTO shift_templates (name, department_id, start_time, end_time) VALUES (?, ?, '09:00:00', '17:00:00')`,
    [name, dept]
  );
  const templateA = await template(deptA, 'Authz template A');
  const templateB = await template(deptB, 'Authz template B');
  const pairingAB = await insert(`INSERT INTO employee_pairings (user_id, other_user_id, kind) VALUES (?, ?, 'apart')`, [empA, empB]);
  const pairingA = await insert(`INSERT INTO employee_pairings (user_id, other_user_id, kind) VALUES (?, ?, 'apart')`, [empA, users.scopedManager]);
  const deptA1 = await insert(`INSERT INTO departments (name, is_active, org_unit_id) VALUES ('Dept A1', 1, ?)`, [unitA1]);
  const fenceB = await insert(`INSERT INTO department_geofences (department_id, name, polygon) VALUES (?, 'Fence B', ?)`, [deptB, JSON.stringify(FENCE.polygon)]);
  const kioskB = await insert(`INSERT INTO kiosk_devices (name, department_id, token_hash) VALUES ('Kiosk B', ?, ?)`, [deptB, 'b'.repeat(64)]);
  const policyId = await insert(
    `INSERT INTO policies (scope_type, policy_key, policy_value, imposed_by_user_id) VALUES ('global', 'authz_policy', '{}', ?)`,
    [users.admin]
  );
  const exception = (shiftId: number) => insert(
    `INSERT INTO policy_exception_requests (policy_id, target_type, target_id, requested_by_user_id) VALUES (?, 'shift_assignment', ?, ?)`,
    [policyId, shiftId, empB]
  );
  const exceptionB = await exception(shiftB);
  const contract = await insert(`INSERT INTO employment_contracts (name) VALUES ('Authz contract')`, []);
  const contractB = await insert(
    `INSERT INTO user_employment_contracts (user_id, contract_id, effective_from) VALUES (?, ?, ?)`,
    [empB, contract, D1]
  );
  // Requested by a person of B, for a shift of A: the shift decides.
  const exceptionA = await exception(shiftA);
  const swap = (requester: number, offered: number, target: number, wanted: number) => insert(
    `INSERT INTO shift_swap_requests (requester_user_id, requester_assignment_id, target_user_id, target_assignment_id, status)
     VALUES (?, ?, ?, ?, 'pending')`,
    [requester, offered, target, wanted]
  );
  const swapA = await swap(empA, asgA, empA, asgASoon);
  const swapAB = await swap(empA, asgA, empB, asgB);
  await insert(
    `INSERT INTO compliance_violations (user_id, code, message, detected_at)
     VALUES (?, 'AUTHZ_A', 'a', '2031-03-05 10:00:00'), (?, 'AUTHZ_B', 'b', '2031-03-05 10:00:00')`,
    [empA, empB]
  );
  // The other assignment of empB, since an assignment on offer cannot be offered again.
  const offerB = await insert(`INSERT INTO shift_swap_offers (assignment_id, user_id) VALUES (?, ?)`, [asgBSoon, empB]);
  const noticeB = await insert(`INSERT INTO notifications (user_id, type, title) VALUES (?, 'authz', 'B')`, [empB]);
  const tokenB = await insert(`INSERT INTO calendar_tokens (user_id, label, token_hash) VALUES (?, 'B', ?)`, [empB, 'c'.repeat(64)]);
  const declareDays = (user: number) => insert(
    `INSERT INTO user_unavailability (user_id, start_date, end_date) VALUES (?, ?, ?)`,
    [user, '2032-03-01', '2032-03-01']
  );
  const unavailableA = await declareDays(empA);
  const unavailableB = await declareDays(empB);
  await admin.query('UPDATE org_units SET manager_user_id = ? WHERE id = ?', [empB, unitB]);
  const approvalB = await insert(
    `INSERT INTO pending_approvals (time_off_request_id, workflow_id, step_id, step_order, assigned_to_user_id, assigned_to_org_unit_id)
     SELECT ?, w.id, s.id, s.step_order, ?, ? FROM approval_workflows w
       JOIN approval_steps s ON s.workflow_id = w.id WHERE w.change_type = 'TimeOff.Request'`,
    [toB, empB, unitB]
  );

  // Access that no longer counts, always wider than what its holder has.
  const expiredRole = (person: number, role: string) => admin.query(
    'INSERT INTO user_roles (user_id, role_id, expires_at) SELECT ?, id, NOW() - INTERVAL 1 DAY FROM roles WHERE name = ?',
    [person, role]
  );
  await expiredRole(users.nobody, 'Administrator');
  await expiredRole(users.scopedManager, 'Manager');
  await expiredRole(loose, 'Administrator');
  const delegate = (from: number, to: number, startsInDays: number, endsInDays: number, active: boolean) => insert(
    `INSERT INTO delegations (delegator_id, delegatee_id, permission_codes, starts_at, expires_at, is_active)
     VALUES (?, ?, '["schedule.read", "schedule.manage", "shift.manage", "assignment.manage", "timeoff.approve"]',
             NOW() + INTERVAL ? DAY, NOW() + INTERVAL ? DAY, ?)`,
    [from, to, startsInDays, endsInDays, active]
  );
  let revokedDelegation = 0;
  for (const person of [users.nobody, users.delegatee]) {
    await delegate(users.unscopedManager, person, -2, -1, true);
    await delegate(users.unscopedManager, person, 1, 2, true);
    revokedDelegation = await delegate(users.unscopedManager, person, -1, 1, false);
    // In force, but its delegator's own role has expired.
    await delegate(loose, person, -1, 1, true);
  }
  await admin.query('INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, 3)', [empB, skill]);

  f = {
    unitA, unitA1, unitB, deptA, deptB, schedA, schedB, shiftA, shiftA2, shiftB, asgA, asgB,
    empA, empB, unassigned, toA, toB, attB, periodA, periodB, loanB, cpB, skill, swapA, swapAB,
    onCallA, onCallB, templateA, templateB, pairingAB, exceptionB, contractB, unassigned2, loose, users,
    deptA1, fenceB, kioskB, pairingA, exceptionA,
    attA, loanA, cpA, policyId, asgBSoon, offerB, noticeB, tokenB, unavailableA, unavailableB, approvalB, revokedDelegation,
  };

  const { database } = require('../../config/database');
  const { buildApp } = require('../../app');
  app = buildApp(database.getPool(), { silent: true });
  closeAppPool = () => database.close();
  spec = require('../../../openapi/openapi.json');

  for (const [principal, email] of Object.entries({
    admin: 'authz-admin@example.com',
    scopedAdmin: 'authz-admin-a@example.com',
    scopedManager: 'authz-mgr-a@example.com',
    unscopedManager: 'authz-mgr-all@example.com',
    employee: 'authz-emp-a@example.com',
    nobody: 'authz-nobody@example.com',
    delegatee: 'authz-delegatee@example.com',
  })) {
    cookies[principal as Principal] = await login(email);
  }

  // The unscoped Manager delegates Manager codes to the delegatee for unit A only.
  const delegation = await request(app).post(`${API}/delegations`).set('Cookie', cookies.unscopedManager!).send({
    delegateeId: users.delegatee,
    permissionCodes: ['schedule.read', 'schedule.manage', 'shift.manage', 'assignment.manage', 'timeoff.approve', 'timeline.read', 'timeline.read_all'],
    expiresAt: '2037-12-31T00:00:00Z',
    scopeOrgUnitId: unitA,
  });
  expect({ status: delegation.status, body: delegation.body }).toMatchObject({ status: 201 });
}, 120_000);

afterAll(async () => {
  if (closeAppPool) await closeAppPool();
  const { closeRedis } = require('../../config/redis') as typeof import('../../config/redis');
  await closeRedis();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
    await admin.end();
  }
}, 30_000);

describe('the matrix covers every mounted operation', () => {
  it('declares exactly the operations the spec publishes', () => {
    const ops = specOperations();
    expect(ops.filter((op) => !AUTHORIZATION_MATRIX[op])).toEqual([]);
    expect(Object.keys(AUTHORIZATION_MATRIX).filter((op) => !ops.includes(op))).toEqual([]);
  });

  // Per method, not per route object: one `router.route()` may answer several
  // methods, and a second method added to it must still need its own entry.
  it('reaches every route and method the app mounts', () => {
    const reached = new Map<object, Set<string>>();
    const resolveAll = (entries: Array<[string, string]>) => {
      for (const [method, path] of entries) {
        const found = resolveRoute(app, method, path);
        expect({ op: `${method} ${path}`, found: Boolean(found) }).toEqual({ op: `${method} ${path}`, found: true });
        if (found) reached.set(found.route, (reached.get(found.route) ?? new Set()).add(method.toLowerCase()));
      }
    };
    resolveAll(specOperations().map((op) => {
      const [m, p] = op.split(' ');
      return [m, `${API}${concretePath(p)}`];
    }));
    resolveAll(Object.keys(EXTRA_OPERATIONS).map((op) => op.split(' ') as [string, string]));
    const unreached = allRoutes(app).flatMap((r) =>
      r.methods.filter((m) => !reached.get(r.route)?.has(m)).map((m) => `${m.toUpperCase()} ${r.path}`)
    );
    expect(unreached).toEqual([]);
  });

  it('gives every org-wide and shared entry a reason', () => {
    const wrong = Object.entries({ ...AUTHORIZATION_MATRIX, ...EXTRA_OPERATIONS })
      .filter(([, rule]) => ['org', 'shared'].includes(rule.scope) && !rule.note?.trim())
      .map(([op]) => op);
    expect(wrong).toEqual([]);
  });

  it('probes every filtered operation as a list', () => {
    const probes = listProbes(f);
    const wrong = Object.entries(AUTHORIZATION_MATRIX).flatMap(([op, rule]) => [
      ...(rule.scope === 'filtered' && !probes[op]?.length ? [`${op} is filtered but has no list probe`] : []),
      ...(rule.scope === 'filtered' && rule.handler?.length && !probes[op]?.some((p) => p.as === 'nobody' || p.as === 'employee')
        ? [`${op} checks ${rule.handler} in its handler but has no list probe without them`] : []),
    ]);
    for (const [op, list] of Object.entries(probes)) {
      if (AUTHORIZATION_MATRIX[op]?.scope !== 'filtered') wrong.push(`${op} is list-probed but not declared filtered`);
      if (list.some((p) => !p.has && p.as !== 'nobody')) wrong.push(`${op} has a list probe that an empty answer would pass`);
    }
    expect(wrong).toEqual([]);
  });

  it('probes every self-service operation on an id with someone else\'s row', () => {
    const probes = foreignOwnerProbes(f);
    const missing = Object.entries(AUTHORIZATION_MATRIX)
      .filter(([op, rule]) => rule.scope === 'self' && op.includes('{') && !probes[op])
      .map(([op]) => op);
    expect(missing).toEqual([]);
    expect(Object.keys(probes).filter((op) => AUTHORIZATION_MATRIX[op]?.scope !== 'self')).toEqual([]);
  });

  it('probes every operation that checks a permission past the route gate without it', () => {
    const pastTheGate = Object.entries(AUTHORIZATION_MATRIX)
      .filter(([, rule]) => rule.scope !== 'filtered' && (rule.handler?.length || (rule.scope === 'unit' && !rule.requires.length)))
      .map(([op]) => op);
    expect(Object.keys(handlerGateProbes(f)).sort()).toEqual(pastTheGate.sort());
  });
});

describe('each operation carries exactly its declared gate', () => {
  const { authenticate } = require('../../middleware/auth') as typeof import('../../middleware/auth');
  const chainOf = (op: string) => {
    const [m, p] = op.split(' ');
    return resolveRoute(app, m, `${API}${concretePath(p)}`)!.chain;
  };

  it('the module guard matches the table', () => {
    const mismatches = Object.entries(AUTHORIZATION_MATRIX).flatMap(([op, rule]) => {
      const guards = chainOf(op).flatMap((handler) => handler.requiredModule ?? []);
      return guards.join() === (rule.module ?? '') ? [] : [`${op}: route has [${guards}], table says ${rule.module}`];
    });
    expect(mismatches).toEqual([]);
  });

  it('authenticate and requirePermission match the table', () => {
    const mismatches: string[] = [];
    for (const [op, rule] of Object.entries(AUTHORIZATION_MATRIX)) {
      const chain = chainOf(op);
      const authed = chain.includes(authenticate as never);
      const codes = chain.map((h) => h.requiredPermission).filter((c): c is string => Boolean(c)).sort();
      const declared = rule.requires === 'public' ? [] : [...rule.requires].sort();
      if (authed !== (rule.requires !== 'public') || codes.join() !== declared.join()) {
        mismatches.push(`${op}: route has ${authed ? 'auth' : 'public'} [${codes}], table says ${JSON.stringify(rule.requires)}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('every operation with a scope guard is declared unit-scoped, and every unit operation is probed', () => {
    const probes = crossUnitProbes(f);
    const wrong: string[] = [];
    for (const [op, rule] of Object.entries(AUTHORIZATION_MATRIX)) {
      const guarded = chainOf(op).some((h) => h.accessRule);
      if (guarded && rule.scope !== 'unit') wrong.push(`${op} has a scope guard but is declared ${rule.scope}`);
      if (rule.scope === 'unit' && !probes[op]?.length) wrong.push(`${op} is unit-scoped but has no cross-unit probe`);
    }
    for (const op of Object.keys(probes)) {
      if (AUTHORIZATION_MATRIX[op]?.scope !== 'unit') wrong.push(`${op} is probed but not declared unit-scoped`);
    }
    expect(wrong).toEqual([]);
  });

  /**
   * Which codes a unit scope can bound, derived from this table rather than
   * kept by hand: a code is bounded when it admits unit-scoped or filtered
   * operations and admits nothing organization-wide — no `org` or
   * `shared` operation, counting the codes the route chain enforces, the codes
   * its scope guards name and the codes its handler checks. A shared read is
   * organization-wide data, so it would let a
   * delegation "for ward A" reach beyond ward A. DelegationService refuses a
   * scoped delegation of any other code (#814 review), so the production list
   * must be exactly this: classifying an operation can only remove a code.
   */
  // `shared` is read-only reference data: a write to it is organization-wide authority.
  // `self` must say whose data it acts on, or it could label an operation that
  // reads other people's; only endpoints returning constants are exempt.
  it('names the owner of every self-service operation', () => {
    const wrong = Object.entries(AUTHORIZATION_MATRIX)
      .filter(([op, rule]) => rule.scope === 'self' && !rule.owner?.trim() && !CONSTANT_ENDPOINTS[op]?.trim())
      .map(([op]) => op);
    expect(wrong).toEqual([]);
    for (const op of Object.keys(CONSTANT_ENDPOINTS)) expect({ op, scope: AUTHORIZATION_MATRIX[op]?.scope }).toEqual({ op, scope: 'self' });
  });

  it('allows shared only on reads', () => {
    const wrong = Object.entries(AUTHORIZATION_MATRIX)
      .filter(([op, rule]) => rule.scope === 'shared' && !op.startsWith('GET '))
      .map(([op]) => op);
    expect(wrong).toEqual([]);
  });

  // Every code an operation uses must be visible to the derivation: an empty
  // `requires` on a signed-in operation that is neither self-service nor
  // owner-decided must say what its handler checks, `[]` included.
  it('declares the handler codes of every signed-in operation without a route gate', () => {
    const wrong = Object.entries(AUTHORIZATION_MATRIX)
      .filter(([, rule]) => Array.isArray(rule.requires) && rule.requires.length === 0)
      .filter(([, rule]) => rule.scope !== 'self' && rule.owner === undefined && rule.handler === undefined)
      .map(([op]) => op);
    expect(wrong).toEqual([]);
  });

  it('derives the codes a scoped delegation may carry from the table', () => {
    const { UNIT_SCOPED_PERMISSIONS } = require('../../services/access/AccessPolicy') as { UNIT_SCOPED_PERMISSIONS?: ReadonlySet<string> };
    const bounded = new Set<string>(HANDLER_SCOPED_CODES);
    const orgWide = new Set<string>();
    for (const [op, rule] of Object.entries(AUTHORIZATION_MATRIX)) {
      const codes = [
        ...(rule.requires === 'public' ? [] : rule.requires),
        ...(rule.handler ?? []),
        ...chainOf(op).flatMap((h) => ((h.accessRule as { permissions?: string[] } | undefined)?.permissions ?? [])),
      ];
      if (rule.scope === 'unit' || rule.scope === 'filtered') codes.forEach((c) => bounded.add(c));
      if (rule.scope === 'org' || rule.scope === 'shared') codes.forEach((c) => orgWide.add(c));
    }
    const derived = [...bounded].filter((c) => !orgWide.has(c)).sort();
    expect([...(UNIT_SCOPED_PERMISSIONS ?? [])].sort()).toEqual(derived);
    for (const code of UNSCOPABLE_DELEGATION_CODES) expect(derived).not.toContain(code);
  });
});

/** Codes the handler (not the route chain) bounds by scope: `timeline.read_all` lifts only the membership bound. */
const HANDLER_SCOPED_CODES = ['timeline.read_all'];

describe('the gate refuses callers without it', () => {
  it('answers 401 to an unauthenticated caller on every non-public operation', async () => {
    const wrong: string[] = [];
    for (const [op, rule] of Object.entries(AUTHORIZATION_MATRIX)) {
      if (rule.requires === 'public') continue;
      const res = await call(null, op);
      if (res.status !== 401) wrong.push(`${op} → ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('answers 403 to a caller lacking the required permission', async () => {
    const verify = await request(app).get(`${API}/auth/verify`).set('Cookie', cookies.employee!);
    const employeeHolds = new Set<string>(verify.body.data.permissions);
    const wrong: string[] = [];
    for (const [op, rule] of Object.entries(AUTHORIZATION_MATRIX) as Array<[string, AuthzRule]>) {
      if (rule.requires === 'public' || rule.requires.length === 0) continue;
      const as: Principal = rule.requires.every((c) => employeeHolds.has(c)) ? 'nobody' : 'employee';
      const res = await call(as, op);
      if (res.status !== 403) wrong.push(`${op} as ${as} → ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  /** The probes that do not answer their expected status, 403 unless stated. */
  const notRefused = async (probes: Record<string, Probe>, by: Principal): Promise<string[]> => {
    const wrong: string[] = [];
    for (const [op, probe] of Object.entries(probes)) {
      const res = await call(probe.as ?? by, op, probe);
      if (res.status !== (probe.status ?? 403)) wrong.push(`${op} → ${res.status} ${JSON.stringify(res.body?.error ?? {})}`);
    }
    return wrong;
  };

  it('refuses a caller without the permission where the handler decides', async () => {
    expect(await notRefused(handlerGateProbes(f), 'nobody')).toEqual([]);
  });

  it('lets an employee download their own vCard (#1200)', async () => {
    const res = await call('employee', 'GET /directory/users/{id}/vcard', { params: { id: f.empA } });
    expect(res.status).toBe(200);
    expect(res.text).toContain('authz-emp-a@example.com');
  });

  it('refuses someone else\'s row on self-service operations, to an administrator too', async () => {
    expect(await notRefused(foreignOwnerProbes(f), 'admin')).toEqual([]);
  });

  it('gives nothing through an expired role or a delegation that is not in force', async () => {
    const { body } = await call('nobody', 'GET /auth/verify');
    expect({ permissions: body.data.permissions, roles: body.data.roles }).toEqual({ permissions: [], roles: [] });
  });
});

describe('optional modules (#755)', () => {
  const moduleOperations = (code: string): string[] =>
    Object.entries(AUTHORIZATION_MATRIX)
      .filter(([, rule]) => rule.module === code)
      .map(([op]) => op);

  /** Operations of the module that answer anything but the guard's 404. */
  const reachable = async (ops: string[], cookie: string): Promise<string[]> => {
    const answered: string[] = [];
    for (const op of ops) {
      const [method, path] = op.split(' ');
      const res = await request(app)[method.toLowerCase() as 'get'](`${API}${concretePath(path)}`).set('Cookie', cookie);
      if (res.status !== 404 || res.body.error?.message !== 'Not Found') answered.push(`${op} → ${res.status}`);
    }
    return answered;
  };

  it('seeds exactly the modules that guard an operation, all of them off', () => {
    const guarded = new Set(Object.values(AUTHORIZATION_MATRIX).flatMap((rule) => rule.module ?? []));
    expect(seededModules.map((m) => m.code).sort()).toEqual([...guarded].sort());
    expect(seededModules.filter((m) => m.is_enabled)).toEqual([]);
  });

  it('answers 404 on every operation of a module that is off', async () => {
    for (const { code } of seededModules) {
      const toggle = (isEnabled: boolean) => call('admin', 'PUT /modules/{code}', { params: { code }, body: { isEnabled } });
      expect((await toggle(false)).status).toBe(200);
      const answered = await reachable(moduleOperations(code), cookies.admin!);
      const listed: string[] = (await call('admin', 'GET /modules/enabled')).body.data;
      expect((await toggle(true)).status).toBe(200);
      expect(listed.sort()).toEqual(seededModules.map((m) => m.code).filter((other) => other !== code).sort());
      expect({ code, answered }).toEqual({ code, answered: [] });
    }
  });
});

describe('org-unit scope (#813)', () => {
  it('refuses another unit\'s ids, in paths and in bodies, with 404', async () => {
    const wrong: string[] = [];
    for (const [op, probes] of Object.entries(crossUnitProbes(f))) {
      for (const probe of probes) {
        const res = await call(probe.as ?? 'scopedManager', op, probe);
        const expected = probe.status ?? 404;
        if (res.status !== expected) {
          wrong.push(`${op} ${JSON.stringify(probe.params ?? {})} ${JSON.stringify(probe.body ?? probe.query ?? {})} → ${res.status} ${JSON.stringify(res.body?.error ?? {})}`);
        } else if (probe.check) {
          try {
            probe.check(res.body);
          } catch {
            wrong.push(`${op} ${JSON.stringify(probe.body ?? {})} → ${JSON.stringify(res.body?.data ?? res.body)}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('refuses a person in no org unit on every write but account placement', async () => {
    const wrong: string[] = [];
    for (const [op, probe] of unassignedPersonProbes(f)) {
      const res = await call('scopedManager', op, probe);
      if (res.status !== 404) wrong.push(`${op} → ${res.status} ${JSON.stringify(res.body?.error ?? {})}`);
    }
    expect(wrong).toEqual([]);
    // The unscoped manager is not bound by it.
    const unscoped = await call('unscopedManager', 'GET /employees/{id}', { params: { id: f.loose } });
    expect(unscoped.status).toBe(200);
  });

  it('lets the scoped manager act on their own unit', async () => {
    for (const [op, probe] of inUnitProbes(f)) {
      const res = await call('scopedManager', op, probe);
      expect({ op, status: res.status }).toEqual({ op, status: probe.status });
    }
  });

  it('lets the manager of the borrowing unit place a borrowed person on the days of the loan, and end it (#1196)', async () => {
    const dayAfter = await insert(
      `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
       VALUES (?, ?, '2031-03-13', '09:00:00', '17:00:00', 1, 3, 'open')`,
      [f.schedA, f.deptA]
    );
    const loan = await insert(
      `INSERT INTO employee_loans (user_id, from_org_unit_id, to_org_unit_id, start_date, end_date, status, requested_by)
       VALUES (?, ?, ?, '2031-03-12', '2031-03-12', 'approved', ?)`,
      [f.empB, f.unitB, f.unitA, f.users.admin]
    );
    const place = (op: string, shiftId: number) =>
      call('scopedManager', op, { body: op === 'POST /assignments/batch' ? { assignments: [{ shiftId, userId: f.empB }] } : { shiftId, userId: f.empB } });

    expect((await place('POST /policies/validate/assignment', f.shiftA2)).status).toBe(200);
    expect((await place('POST /assignments', dayAfter)).status).toBe(404);
    expect((await place('POST /assignments/batch', dayAfter)).body.data).toMatchObject({ succeeded: 0, failed: 1 });
    const placed = await place('POST /assignments', f.shiftA2);
    expect(placed.status).toBe(201);
    // The loan lends the person for shifts; the rest of their record stays with their own unit.
    expect((await call('scopedManager', 'GET /assignments/user/{userId}', { params: { userId: f.empB } })).status).toBe(404);

    const ended = await call('scopedManager', 'POST /org/loans/{id}/cancel', { params: { id: loan } });
    expect({ status: ended.status, loan: ended.body.data?.status }).toEqual({ status: 200, loan: 'cancelled' });
    await admin.query('DELETE FROM shift_assignments WHERE id = ?', [placed.body.data.id]);
    expect((await place('POST /assignments', f.shiftA2)).status).toBe(404);
    expect((await call('scopedManager', 'POST /org/loans/{id}/cancel', { params: { id: loan } })).status).toBe(409);
  });

  it('filters list endpoints to the caller\'s units', async () => {
    const wrong: string[] = [];
    for (const [op, probes] of Object.entries(listProbes(f))) {
      for (const probe of probes) {
        const as = probe.as ?? 'scopedManager';
        const res = await call(as, op, { query: probe.query });
        if (res.status !== 200) wrong.push(`${op} as ${as} → ${res.status}`);
        else if (probe.leaks(res)) wrong.push(`${op} as ${as} leaks unit B`);
        else if (probe.has && !probe.has(res)) wrong.push(`${op} as ${as} misses unit A`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('leaves unscoped callers unrestricted', async () => {
    for (const as of ['admin', 'unscopedManager'] as Principal[]) {
      const res = await call(as, 'GET /schedules/{id}', { params: { id: f.schedB } });
      expect({ as, status: res.status }).toEqual({ as, status: 200 });
    }
  });
});

/** Every employee holds an organization-wide `employee.read`, so these answers must leave the values out. */
describe('the hourly rate and the last sign-in of a person (#1282)', () => {
  type Person = { id: number; hourlyRate?: number | null; lastLogin?: string | null };
  const send = (cookie: string, method: 'get' | 'put', path: string, body?: object) =>
    request(app)[method](`${API}${path}`).set('Cookie', cookie).send(body);

  /** Who of the people in the answer comes with a private value; nobody comes with the token version. */
  const paid = async (cookie: string, path: string): Promise<number[]> => {
    const res = await send(cookie, 'get', path);
    expect({ path, status: res.status }).toEqual({ path, status: 200 });
    const people = ([] as Person[]).concat(res.body.data);
    expect(people.filter((p) => 'tokenVersion' in p)).toEqual([]);
    return people
      .filter((p) => 'hourlyRate' in p || 'lastLogin' in p || 'twoFactorEnabled' in p).map((p) => p.id).sort((a, b) => a - b);
  };

  it('are an employee\'s own only', async () => {
    const cookie = cookies.employee!;
    const own = (await send(cookie, 'get', `/employees/${f.empA}`)).body.data;
    expect(own).toMatchObject({ hourlyRate: 20, lastLogin: expect.any(String), twoFactorEnabled: false });
    expect((await send(cookie, 'get', '/auth/verify')).body.data).not.toHaveProperty('tokenVersion');
    expect(idsOf(await send(cookie, 'get', '/employees'))).toContain(f.empB);
    for (const path of ['/employees', '/employees?page=1&pageSize=100', `/employees/department/${f.deptA}`, `/users/${f.empA}`]) {
      expect({ path, paid: await paid(cookie, path) }).toEqual({ path, paid: [f.empA] });
    }
    for (const path of [`/employees/${f.empB}`, `/employees/department/${f.deptB}`]) {
      expect({ path, paid: await paid(cookie, path) }).toEqual({ path, paid: [] });
    }
    const [header] = (await send(cookie, 'get', '/employees/export')).text.split('\n');
    expect(header).toMatch(/email/i);
    expect(header).not.toMatch(/rate|sign|login/i);
  });

  it('are shown to a manager for the people of their own units, whoever else they can read', async () => {
    const email = 'authz-lead@example.com';
    const lead = await createUser(email, f.unitA, 'Employee');
    await admin.query(
      `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id) SELECT ?, id, ? FROM roles WHERE name = 'Manager'`,
      [lead, f.unitA]
    );
    const cookie = await login(email);
    const [members] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT DISTINCT user_id FROM user_org_units WHERE org_unit_id IN (?, ?) ORDER BY user_id', [f.unitA, f.unitA1]
    );

    expect(idsOf(await send(cookie, 'get', '/employees'))).toContain(f.empB);
    expect(await paid(cookie, '/employees')).toEqual(members.map((m) => m.user_id));
    expect(await paid(cookie, `/employees/${f.empA}`)).toEqual([f.empA]);
    expect(await paid(cookie, `/employees/${f.empB}`)).toEqual([]);

    // An account in no unit may be edited, and its hidden rate survives the edit.
    const saved = await send(cookie, 'put', `/employees/${f.loose}`, { position: 'Porter' });
    expect({ status: saved.status, position: saved.body.data.position }).toEqual({ status: 200, position: 'Porter' });
    expect(saved.body.data).not.toHaveProperty('hourlyRate');
    expect(saved.body.data).not.toHaveProperty('lastLogin');
    const [[stored]] = await admin.query<mysql.RowDataPacket[]>('SELECT hourly_rate FROM users WHERE id = ?', [f.loose]);
    expect(Number(stored.hourly_rate)).toBe(20);
  });

  it('are not shown by the directory of accounts to someone who may read it but manages nobody', async () => {
    const email = 'authz-directory@example.com';
    const reader = await insert(`INSERT INTO roles (name) VALUES ('Authz directory reader')`);
    await admin.query(
      `INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN ('user.read', 'user.read_all')`,
      [reader]
    );
    const id = await createUser(email, null, 'Authz directory reader');
    const cookie = await login(email);
    expect(await paid(cookie, '/users')).toEqual([id]);
    expect(await paid(cookie, `/users/${f.empA}`)).toEqual([]);
  });
});

describe('an organization-wide department.manage', () => {
  it('manages only the departments its holder heads', async () => {
    const op = 'PUT /departments/{id}';
    const probe = { params: { id: f.deptA1 }, body: { description: 'x' } };
    expect((await call('unscopedManager', op, probe)).status).toBe(403);
    await admin.query('UPDATE departments SET manager_id = ? WHERE id = ?', [f.users.unscopedManager, f.deptA1]);
    expect((await call('unscopedManager', op, probe)).status).toBe(200);
  });
});

describe('scope follows the grant that carries the permission (#926)', () => {
  it('does not spread one role\'s permissions over another role\'s unit', async () => {
    const id = await createUser('authz-two-roles@example.com', null, 'Manager', f.unitA);
    const reader = await insert(`INSERT INTO roles (name) VALUES ('Authz schedule reader')`);
    await admin.query(`INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = 'schedule.read'`, [reader]);
    await admin.query('INSERT INTO user_roles (user_id, role_id, scope_org_unit_id) VALUES (?, ?, ?)', [id, reader, f.unitB]);
    const cookie = await login('authz-two-roles@example.com');
    const read = (schedule: number) => request(app).get(`${API}/schedules/${schedule}`).set('Cookie', cookie);
    const write = (schedule: number) => request(app).put(`${API}/schedules/${schedule}`).set('Cookie', cookie).send({ notes: 'x' });

    expect((await read(f.schedA)).status).toBe(200);
    expect((await write(f.schedA)).status).toBe(200);
    expect((await read(f.schedB)).status).toBe(200);
    expect((await write(f.schedB)).status).toBe(404);
  });
});

describe('delegation scope (#814)', () => {
  it('applies delegated permissions only inside the delegation\'s scope', async () => {
    for (const [op, probe] of delegateeProbes(f)) {
      const res = await call('delegatee', op, probe);
      expect({ op, id: probe.params ?? probe.body, status: res.status }).toEqual({ op, id: probe.params ?? probe.body, status: probe.status ?? 404 });
    }
    const list = await request(app).get(`${API}/schedules`).set('Cookie', cookies.delegatee!);
    expect(list.status).toBe(200);
    expect(list.body.data.map((s: { id: number }) => s.id)).toEqual([f.schedA]);
  });

  it('refuses a scoped delegator a delegation wider than their own scope with 422', async () => {
    const base = {
      delegateeId: f.users.nobody,
      permissionCodes: ['schedule.read'],
      expiresAt: '2037-12-31T00:00:00Z',
    };
    for (const scopeOrgUnitId of [null, f.unitB]) {
      const res = await request(app).post(`${API}/delegations`).set('Cookie', cookies.scopedManager!).send({ ...base, scopeOrgUnitId });
      expect({ scopeOrgUnitId, status: res.status, code: res.body.error?.code }).toEqual({ scopeOrgUnitId, status: 422, code: 'DELEGATION_INVALID' });
    }
    const inside = await request(app).post(`${API}/delegations`).set('Cookie', cookies.scopedManager!).send({ ...base, scopeOrgUnitId: f.unitA1 });
    expect(inside.status).toBe(201);
  });

  it('publishes the codes a unit-scoped delegation may carry, for the Delegations page', async () => {
    const { UNIT_SCOPED_PERMISSIONS } = require('../../services/access/AccessPolicy') as { UNIT_SCOPED_PERMISSIONS?: ReadonlySet<string> };
    const res = await request(app).get(`${API}/delegations/delegable-for-unit`).set('Cookie', cookies.employee!);
    expect(res.status).toBe(200);
    expect(res.body.data.permissionCodes).toEqual([...(UNIT_SCOPED_PERMISSIONS ?? [])].sort());
  });

  it('refuses a scoped delegation of a code that acts organization-wide', async () => {
    for (const code of UNSCOPABLE_DELEGATION_CODES) {
      const res = await request(app).post(`${API}/delegations`).set('Cookie', cookies.admin!).send({
        delegateeId: f.users.nobody,
        permissionCodes: [code],
        expiresAt: '2037-12-31T00:00:00Z',
        scopeOrgUnitId: f.unitA,
      });
      expect({ code, status: res.status, error: res.body.error?.code }).toEqual({ code, status: 422, error: 'DELEGATION_INVALID' });
    }
  });

  it('bounds the aggregate calendar feed by a delegated scope', async () => {
    const token = await request(app).post(`${API}/calendar/tokens`).set('Cookie', cookies.delegatee!).send({ label: 'authz' });
    expect(token.status).toBe(201);
    const feed = await request(app).get(`${API}/calendar/aggregate.ics`).query({ token: token.body.data.token, futureDays: 30 });
    expect(feed.status).toBe(200);
    expect({ hasA: feed.text.includes('Dept A'), hasB: feed.text.includes('Dept B') }).toEqual({ hasA: true, hasB: false });
    // Control: the same feed for an unscoped reader does carry unit B.
    const adminToken = await request(app).post(`${API}/calendar/tokens`).set('Cookie', cookies.admin!).send({ label: 'authz' });
    const all = await request(app).get(`${API}/calendar/aggregate.ics`).query({ token: adminToken.body.data.token, futureDays: 30 });
    expect(all.text).toContain('Dept B');
  });
});

/**
 * An employee holds `schedule.read`, so a draft must be refused by its state:
 * here on every surface that can show a schedule, a shift or an assignment.
 */
describe('drafts are hidden from employees (#999)', () => {
  const NOTE = 'authz-draft-note';
  let day: string;
  let draft: { schedule: number; shift: number; mine: number; theirs: number };
  let live: { schedule: number; mine: number; offer: number };

  const shiftOn = (schedule: number, inDays: number, minStaff = 1) => insert(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status, notes)
     VALUES (?, ?, CURDATE() + INTERVAL ? DAY, '09:00:00', '17:00:00', ?, 3, 'open', ?)`,
    [schedule, f.deptA, inDays, minStaff, schedule === draft?.schedule ? NOTE : null]
  );
  const assign = (shift: number, user: number) =>
    insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'pending')`, [shift, user]);

  beforeAll(async () => {
    const mate = await createUser('authz-mate@example.com', f.unitA, 'Employee');
    const schedule = (name: string, status: string) => insert(
      `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
       VALUES (?, CURDATE(), CURDATE() + INTERVAL 20 DAY, ?, ?, ?)`,
      [name, f.deptA, status, f.users.admin]
    );
    const [[today]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT DATE_FORMAT(CURDATE() + INTERVAL 9 DAY, '%Y-%m-%d') AS day`
    );
    day = today.day;
    draft = { schedule: await schedule('Draft plan', 'draft'), shift: 0, mine: 0, theirs: 0 };
    draft.shift = await shiftOn(draft.schedule, 9, 2);
    draft.mine = await assign(draft.shift, f.empA);
    draft.theirs = await assign(await shiftOn(draft.schedule, 10), mate);
    await assign(await shiftOn(draft.schedule, 0), f.empA);

    const liveSchedule = await schedule('Live plan', 'published');
    live = { schedule: liveSchedule, mine: await assign(await shiftOn(liveSchedule, 12), f.empA), offer: 0 };
    live.offer = await insert(
      `INSERT INTO shift_swap_offers (assignment_id, user_id, status) VALUES (?, ?, 'open')`,
      [await assign(await shiftOn(liveSchedule, 13), mate), mate]
    );
  });

  /** Every read that could show the draft; `true` when it does. */
  const surfaces = (token: string): Array<[string, Probe, (res: request.Response) => boolean]> => {
    const ok = (res: request.Response) => res.status === 200;
    const lists = (id: number) => (res: request.Response) => idsOf(res).includes(id);
    const mentions = (text: string) => (res: request.Response) => res.text.includes(text);
    return [
      ['GET /schedules', {}, lists(draft.schedule)],
      ['GET /schedules/{id}', { params: { id: draft.schedule } }, ok],
      ['GET /schedules/{id}/shifts', { params: { id: draft.schedule } }, ok],
      ['GET /schedules/{id}/predecessor-candidates', { params: { id: live.schedule } }, lists(draft.schedule)],
      ['GET /schedules/department/{departmentId}', { params: { departmentId: f.deptA } }, lists(draft.schedule)],
      ['GET /schedules/user/{userId}', { params: { userId: f.empA } }, lists(draft.schedule)],
      ['GET /shifts', {}, lists(draft.shift)],
      ['GET /shifts/export', {}, mentions(NOTE)],
      ['GET /shifts/{id}', { params: { id: draft.shift } }, ok],
      ['GET /shifts/schedule/{scheduleId}', { params: { scheduleId: draft.schedule } }, ok],
      ['GET /shifts/department/{departmentId}', { params: { departmentId: f.deptA } }, lists(draft.shift)],
      ['GET /assignments/{id}', { params: { id: draft.mine } }, ok],
      ['GET /assignments/user/{userId}', { params: { userId: f.empA } }, lists(draft.mine)],
      ['GET /timeline', { query: { from: day, to: day } }, (res) => res.body.data.bars.length > 0],
      ['GET /dashboard/attention-items', {}, (res) => res.body.data.understaffedShifts.items.some((i: { id: number }) => i.id === draft.shift)],
      ['GET /calendar/aggregate.ics', { query: { token } }, mentions(NOTE)],
      ['GET /calendar/feed.ics', { query: { token } }, mentions(NOTE)],
    ];
  };

  const seenBy = async (as: Principal): Promise<string[]> => {
    const created = await call(as, 'POST /calendar/tokens', { body: { label: 'draft' } });
    const seen: string[] = [];
    for (const [op, probe, shows] of surfaces(created.body.data.token)) {
      if (shows(await call(as, op, probe))) seen.push(op);
    }
    return seen;
  };
  const allSurfaces = () => surfaces('').map(([op]) => op);
  const shiftsToday = async (as: Principal) => (await call(as, 'GET /dashboard/stats')).body.data.todayShifts as number;

  it('shows the draft to the planner of its unit and to no employee, on any surface', async () => {
    expect(await seenBy('employee')).toEqual([]);
    // The planner works no shift of the draft, so only their own feed lacks it.
    expect(await seenBy('scopedManager')).toEqual(allSurfaces().filter((op) => op !== 'GET /calendar/feed.ics'));
  });

  it('refuses every employee action on a draft shift as if it did not exist', async () => {
    const actions: Array<[string, Probe]> = [
      ['PATCH /assignments/{id}/confirm', { params: { id: draft.mine } }],
      ['PATCH /assignments/{id}/decline', { params: { id: draft.mine } }],
      ['GET /assignments/{id}/swap-candidates', { params: { id: draft.mine } }],
      ['POST /shift-swap', { body: { requesterAssignmentId: draft.mine, targetAssignmentId: draft.theirs } }],
      ['POST /shift-swap', { body: { requesterAssignmentId: live.mine, targetAssignmentId: draft.theirs } }],
      ['POST /shift-swap/open', { body: { assignmentId: draft.mine } }],
      ['POST /shift-swap/open/{id}/claim', { params: { id: live.offer }, body: { assignmentId: draft.mine } }],
    ];
    for (const [op, probe] of actions) {
      const res = await call('employee', op, probe);
      expect({ op, probe, status: res.status }).toEqual({ op, probe, status: 404 });
    }
    const punch = await call('employee', 'POST /attendance/clock-in');
    expect({ status: punch.status, linkedTo: punch.body.data?.shiftAssignmentId }).toEqual({ status: 201, linkedTo: null });
  });

  it('keeps a draft archived without being published hidden', async () => {
    await admin.query(`UPDATE schedules SET status = 'archived' WHERE id = ?`, [draft.schedule]);
    expect(await seenBy('employee')).toEqual([]);
    await admin.query(`UPDATE schedules SET status = 'draft' WHERE id = ?`, [draft.schedule]);
  });

  it('shows it everywhere once it is published', async () => {
    const candidates = async () =>
      (await call('employee', 'GET /assignments/{id}/swap-candidates', { params: { id: live.mine } }))
        .body.data.candidates.map((c: { assignmentId: number }) => c.assignmentId);
    expect(await candidates()).not.toContain(draft.theirs);
    const shiftsBefore = await shiftsToday('employee');

    const published = await call('scopedManager', 'PATCH /schedules/{id}/publish', { params: { id: draft.schedule } });
    expect(published.status).toBe(200);

    expect(await seenBy('employee')).toEqual(allSurfaces());
    expect(await candidates()).toContain(draft.theirs);
    expect(await shiftsToday('employee')).toBe(shiftsBefore + 1);
    const confirmed = await call('employee', 'PATCH /assignments/{id}/confirm', { params: { id: draft.mine } });
    expect(confirmed.status).toBe(200);
  });

  it('lets a colleague of the unit claim an open offer, with their own shift only (#1171)', async () => {
    // The head of the offerer's unit decides the swap; without one it cannot be asked for.
    await admin.query('UPDATE org_units SET manager_user_id = ? WHERE id = ?', [f.users.scopedManager, f.unitA]);
    const claim = (assignmentId: number) =>
      call('employee', 'POST /shift-swap/open/{id}/claim', { params: { id: live.offer }, body: { assignmentId } });
    expect((await claim(draft.theirs)).status).toBe(409);
    expect((await claim(live.mine)).status).toBe(201);
  });
});
