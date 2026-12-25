/**
 * Answers a person who asks for their data, or asks for it to be erased (#1036).
 *
 * Erasing anonymizes: the account row stays, so the hours worked, the approvals
 * and the audit trail still refer to someone, but nothing left in it says who.
 * A real DELETE would cascade through those records or be refused by them.
 *
 * What stays: the audit trail, which is append-only by trigger and is the
 * evidence of who did what, and what other people wrote about the person in
 * their own records and notifications. Hours, dates and the hourly rate stay
 * too, because past labour costs are computed from them.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { withTransaction } from '../utils/transaction';
import { AuditLogService } from './AuditLogService';
import { invalidateAuthContext } from './cacheStore';
import { cancelFutureAssignments } from './futureShifts';
import { OnCallService } from './OnCallService';
import { unusablePassword } from './PasswordTokenService';
import { PersonHistoryService, PersonHistorySnapshot } from './PersonHistoryService';
import { RefreshTokenService } from './RefreshTokenService';

const day = (column: string): string => `DATE_FORMAT(${column}, '%Y-%m-%d')`;

/**
 * The sections of an export; each query takes the person's id once. Columns are
 * named, so a secret added to a table later is not published by itself.
 */
export const SECTIONS = {
  customFields: 'SELECT field_key AS `key`, field_value AS value, is_public AS isPublic FROM user_custom_fields WHERE user_id = ?',
  preferences: `SELECT max_hours_per_week AS maxHoursPerWeek, min_hours_per_week AS minHoursPerWeek,
      max_consecutive_days AS maxConsecutiveDays, notes
    FROM user_preferences WHERE user_id = ?`,
  shiftPreferences: `SELECT weekday, time_of_day AS timeOfDay, wish FROM user_shift_preferences
    WHERE user_id = ? ORDER BY weekday, time_of_day`,
  departments: 'SELECT d.name FROM user_departments ud JOIN departments d ON d.id = ud.department_id WHERE ud.user_id = ?',
  orgUnits: 'SELECT o.name, uo.is_primary AS isPrimary FROM user_org_units uo JOIN org_units o ON o.id = uo.org_unit_id WHERE uo.user_id = ?',
  roles: 'SELECT r.name, ur.scope_org_unit_id AS scopeOrgUnitId, ur.expires_at AS expiresAt FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?',
  skills: 'SELECT s.name, us.proficiency_level AS proficiencyLevel FROM user_skills us JOIN skills s ON s.id = us.skill_id WHERE us.user_id = ?',
  contracts: `SELECT c.name, ${day('uc.effective_from')} AS effectiveFrom, ${day('uc.effective_to')} AS effectiveTo
    FROM user_employment_contracts uc JOIN employment_contracts c ON c.id = uc.contract_id WHERE uc.user_id = ?`,
  leaveEntitlements: 'SELECT year, days FROM leave_entitlements WHERE user_id = ? ORDER BY year',
  assignments: `SELECT ${day('s.date')} AS date, s.start_time AS startTime, s.end_time AS endTime,
      s.break_minutes AS breakMinutes, d.name AS department, sa.status, sa.notes, sa.assigned_at AS assignedAt, sa.confirmed_at AS confirmedAt
    FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id JOIN departments d ON d.id = s.department_id
    WHERE sa.user_id = ? ORDER BY s.date`,
  onCall: `SELECT ${day('p.date')} AS date, p.start_time AS startTime, p.end_time AS endTime, a.notes
    FROM on_call_assignments a JOIN on_call_periods p ON p.id = a.period_id WHERE a.user_id = ? ORDER BY p.date`,
  attendance: `SELECT clock_in AS clockIn, clock_out AS clockOut, source, status, notes, review_notes AS reviewNotes
    FROM attendance_records WHERE user_id = ? ORDER BY clock_in`,
  closedHours: `SELECT ${day('p.start_date')} AS startDate, ${day('p.end_date')} AS endDate, l.total_hours AS totalHours,
      l.overtime_hours AS overtimeHours, l.night_hours AS nightHours, l.sunday_hours AS sundayHours
    FROM attendance_period_lines l JOIN attendance_periods p ON p.id = l.period_id WHERE l.user_id = ? ORDER BY p.start_date`,
  timeOff: `SELECT ${day('start_date')} AS startDate, ${day('end_date')} AS endDate, start_time AS startTime,
      end_time AS endTime, type, reason, status,
      review_notes AS reviewNotes, created_at AS createdAt
    FROM time_off_requests WHERE user_id = ? ORDER BY start_date`,
  unavailability: `SELECT ${day('start_date')} AS startDate, ${day('end_date')} AS endDate, start_time AS startTime,
      end_time AS endTime, reason
    FROM user_unavailability WHERE user_id = ? ORDER BY start_date`,
  swapRequests: `SELECT status, notes, review_notes AS reviewNotes, created_at AS createdAt
    FROM shift_swap_requests WHERE requester_user_id = ? ORDER BY created_at`,
  swapOffers: 'SELECT status, notes, created_at AS createdAt FROM shift_swap_offers WHERE user_id = ? ORDER BY created_at',
  loans: `SELECT f.name AS fromOrgUnit, t.name AS toOrgUnit, ${day('l.start_date')} AS startDate, ${day('l.end_date')} AS endDate,
      l.reason, l.status, l.review_notes AS reviewNotes
    FROM employee_loans l JOIN org_units f ON f.id = l.from_org_unit_id JOIN org_units t ON t.id = l.to_org_unit_id
    WHERE l.user_id = ? ORDER BY l.start_date`,
  policyExceptions: `SELECT target_type AS targetType, target_id AS targetId, reason, status, review_notes AS reviewNotes, created_at AS createdAt
    FROM policy_exception_requests WHERE user_id = ? ORDER BY created_at`,
  ruleViolations: 'SELECT code, message, detected_at AS detectedAt FROM compliance_violations WHERE user_id = ? ORDER BY detected_at',
  notifications: 'SELECT type, title, body, is_read AS isRead, created_at AS createdAt FROM notifications WHERE user_id = ? ORDER BY created_at',
  signInProviders: `SELECT p.name, i.subject_id AS subjectId, i.created_at AS createdAt
    FROM sso_identities i JOIN sso_providers p ON p.id = i.provider_id WHERE i.user_id = ?`,
  devices: 'SELECT platform, is_active AS isActive, created_at AS createdAt FROM device_push_tokens WHERE user_id = ?',
  calendarFeeds: 'SELECT label, created_at AS createdAt, revoked_at AS revokedAt FROM calendar_tokens WHERE user_id = ?',
  // Without the description and the snapshots, which can name other people.
  actions: `SELECT action, entity_type AS entityType, entity_id AS entityId, ip_address AS ipAddress, user_agent AS userAgent, created_at AS createdAt
    FROM audit_logs WHERE user_id = ? ORDER BY id`,
};

type Sections = Record<keyof typeof SECTIONS, RowDataPacket[]>;

export type PersonalDataExport = Sections & {
  exportedAt: Date;
  account: Record<string, unknown>;
  history: PersonHistorySnapshot;
};

/** Rows that only describe the person or let them in. */
export const DELETED_FROM = [
  'refresh_tokens', 'password_tokens', 'two_factor_methods', 'sso_identities', 'calendar_tokens',
  'push_subscriptions', 'device_push_tokens', 'notifications', 'user_custom_fields', 'user_preferences',
  'user_shift_preferences', 'user_skills', 'user_roles', 'employee_pairings', 'leave_entitlements',
];

/** Free text about the person in records that stay. */
const CLEARED = [
  'UPDATE shift_assignments SET notes = NULL WHERE user_id = ?',
  'UPDATE on_call_assignments SET notes = NULL WHERE user_id = ?',
  'UPDATE attendance_records SET notes = NULL, review_notes = NULL WHERE user_id = ?',
  'UPDATE shift_swap_requests SET notes = NULL, review_notes = NULL WHERE requester_user_id = ?',
  'UPDATE shift_swap_offers SET notes = NULL WHERE user_id = ?',
  'UPDATE time_off_requests SET reason = NULL, review_notes = NULL WHERE user_id = ?',
  'UPDATE user_unavailability SET reason = NULL WHERE user_id = ?',
  'UPDATE employee_loans SET reason = NULL, review_notes = NULL WHERE user_id = ?',
  'UPDATE policy_exception_requests SET reason = NULL, review_notes = NULL WHERE user_id = ?',
  `UPDATE pending_approvals pa JOIN time_off_requests r ON r.id = pa.time_off_request_id
      SET pa.decision_note = NULL WHERE r.user_id = ?`,
  `UPDATE pending_approvals pa JOIN employee_loans r ON r.id = pa.employee_loan_id
      SET pa.decision_note = NULL WHERE r.user_id = ?`,
  `UPDATE pending_approvals pa JOIN shift_swap_requests r ON r.id = pa.shift_swap_request_id
      SET pa.decision_note = NULL WHERE r.requester_user_id = ?`,
  `UPDATE pending_approvals pa JOIN policy_exception_requests r ON r.id = pa.policy_exception_id
      SET pa.decision_note = NULL WHERE r.user_id = ?`,
];

export class PersonalDataService {
  private readonly audit: AuditLogService;
  private readonly history: PersonHistoryService;
  private readonly refreshTokens: RefreshTokenService;
  private readonly onCall: OnCallService;

  constructor(private readonly pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.history = new PersonHistoryService(pool);
    this.refreshTokens = new RefreshTokenService(pool);
    this.onCall = new OnCallService(pool);
  }

  /** Everything the system holds about a person, except secrets and what names other people. */
  async export(id: number, actorId: number): Promise<PersonalDataExport> {
    const [[account]] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, email, first_name AS firstName, last_name AS lastName, employee_id AS employeeId, position,
              hourly_rate AS hourlyRate, phone, is_active AS isActive, last_login AS lastLogin,
              created_at AS createdAt, updated_at AS updatedAt,
              erased_at AS erasedAt, CURRENT_TIMESTAMP AS exportedAt,
              DATE_FORMAT(CURRENT_TIMESTAMP, '%Y-%m-%d %H:%i:%s') AS asOf
         FROM users WHERE id = ?`,
      [id]
    );
    if (!account) throw new NotFoundError('User not found');
    const { exportedAt, asOf, ...person } = account;

    const sections = {} as Sections;
    for (const name of Object.keys(SECTIONS) as Array<keyof Sections>) {
      [sections[name]] = await this.pool.execute<RowDataPacket[]>(SECTIONS[name], [id]);
    }
    const history = await this.history.getSnapshot(id, asOf);

    // Nobody takes a person's file without leaving a trace.
    await this.audit.write({
      actorId,
      action: 'user.export',
      entityType: 'user',
      entityId: id,
      description: 'Personal data exported',
      throwOnFailure: true,
    });
    return { exportedAt, account: person, history, ...sections };
  }

  /**
   * Erases a person for good. `name` must be their full name, typed by whoever
   * asks. Who may do it, and never on themselves, is `UserAuthorityService`.
   */
  async erase(id: number, name: string, actorId: number): Promise<void> {
    await withTransaction(this.pool, async (conn) => {
      const cancelledAssignments = await cancelFutureAssignments(conn, id);
      const freedOnCallPeriods = await this.onCall.takeOffForEndedAccount(conn, id, actorId);
      await this.assertAnotherAdministrator(id, conn);
      const [[person]] = await conn.execute<RowDataPacket[]>(
        'SELECT email, first_name, last_name, erased_at FROM users WHERE id = ? FOR UPDATE',
        [id]
      );
      if (!person) throw new NotFoundError('User not found');
      if (person.erased_at) throw new ConflictError('The data of this person was already erased');
      if (name !== `${person.first_name} ${person.last_name}`.trim()) {
        throw new ValidationError('The name does not match the account');
      }

      await this.refreshTokens.revokeAllForUser(id, conn);
      for (const table of DELETED_FROM) await conn.execute(`DELETE FROM ${table} WHERE user_id = ?`, [id]);
      await conn.execute('DELETE FROM employee_pairings WHERE other_user_id = ?', [id]);
      await conn.execute('DELETE FROM email_outbox WHERE recipient_email = ? OR password_link_user_id = ?', [person.email, id]);
      await conn.execute(
        'UPDATE delegations SET is_active = FALSE WHERE (delegator_id = ? OR delegatee_id = ?) AND is_active = TRUE',
        [id, id]
      );
      for (const sql of CLEARED) await conn.execute(sql, [id]);
      // The id keeps erased people apart in rosters and reports.
      await conn.execute(
        `UPDATE users
            SET email = ?, password_hash = ?, first_name = 'Erased', last_name = ?, employee_id = NULL, phone = NULL,
                position = NULL, last_login = NULL, two_factor_recovery_codes = NULL, is_active = FALSE,
                erased_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [`erased-${id}@erased.invalid`, unusablePassword(), `person ${id}`, id]
      );
      await this.audit.write(
        {
          actorId,
          action: 'user.erase',
          entityType: 'user',
          entityId: id,
          description: 'Personal data erased',
          after: { cancelledAssignments, freedOnCallPeriods },
          throwOnFailure: true,
        },
        conn
      );
    });
    await invalidateAuthContext(id);
  }

  /** Locks the administrators, so that two of them cannot erase each other at once. */
  private async assertAnotherAdministrator(id: number, conn: PoolConnection): Promise<void> {
    const [admins] = await conn.execute<RowDataPacket[]>(
      `SELECT ur.user_id
         FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id
        WHERE r.is_system = TRUE AND ur.scope_org_unit_id IS NULL AND u.is_active = TRUE
          AND (ur.expires_at IS NULL OR ur.expires_at > CURRENT_TIMESTAMP)
          FOR UPDATE`
    );
    if (admins.length > 0 && admins.every((row) => row.user_id === id)) {
      throw new ConflictError('The last administrator cannot be erased');
    }
  }
}
