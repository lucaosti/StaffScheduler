/**
 * Type Definitions for Staff Scheduler Frontend
 * 
 * Comprehensive type definitions covering all data models, interfaces,
 * and API contracts for the Staff Scheduler React application.
 * 
 * Modules:
 * - User Authentication and Authorization
 * - Employee Management
 * - Shift and Schedule Management
 * - Assignment and Approval Workflows
 * - API Request/Response Types
 * - Component Props and State Types
 * 
 * @author Luca Ostinelli
 */

// ── Shared domain contract ────────────────────────────────────────────────────
// Permission, Role and UserRoleAssignment are declared once in
// @staff-scheduler/shared and re-exported here, so both sides cannot drift.
// Importing them from this barrel keeps every existing call site unchanged.
import type {
  Permission,
  Role,
  UserRoleAssignment,
  Shift,
  Schedule,
  User,
  AuditLogEntry,
  Department,
  OrgUnit,
  Timestamp,
  TimeOffRequest,
  LeaveYear,
  ShiftSwapRequest,
  ShiftAssignment,
  ReplanProposal,
  EmployeeSkill,
  ScheduleWithShifts,
  GenerationResult,
  AvailableEmployee,
  OpenShifts,
  Unavailability,
  SoftRuleBreach,
  Geofence,
  GeoPoint,
  KioskDevice,
} from '@staff-scheduler/shared';
export type {
  Permission,
  Role,
  UserRoleAssignment,
  Shift,
  Schedule,
  User,
  AuditLogEntry,
  Department,
  OrgUnit,
  Timestamp,
  TimeOffRequest,
  LeaveYear,
  ShiftSwapRequest,
  ShiftAssignment,
  ReplanProposal,
  EmployeeSkill,
  ScheduleWithShifts,
  GenerationResult,
  AvailableEmployee,
  OpenShifts,
  Unavailability,
  SoftRuleBreach,
  Geofence,
  GeoPoint,
  KioskDevice,
};


// Types for StaffScheduler Frontend (aligned with backend schema)

type ID = number | string;

// User Authentication (with N-level hierarchy)

export interface LoginResponse {
  user: User;
  /**
   * Present only when the request carried the mobile-client signal
   * (`X-Client-Type: mobile`) — the Capacitor app's WebView cannot rely on
   * the httpOnly session cookies the way the web SPA does, so it also
   * receives the raw token values here to hand to native secure storage.
   * Absent for every ordinary web request; the cookies remain the sole
   * mechanism there.
   */
  accessToken?: string;
  refreshToken?: string;
}

/**
 * An employee, as the API returns it — which is a user row: EmployeeService
 * delegates to UserService, so this is `User` plus the display-only extras the
 * employees endpoints join in.
 *
 * The previous declaration modelled a matrix organisation the server never
 * implemented: `employeeType`, `hireDate`, `contractFrom`/`contractTo`,
 * `primaryUnit`/`secondaryUnits`, `primarySupervisor`/`secondarySupervisors`,
 * `hierarchyPath`, `targetHours` and `supervisorName` exist nowhere in the
 * backend, so nothing could ever populate them. None was read, which is the
 * only reason they were harmless — a phantom field stays inert until something
 * reads it, and then it becomes the audit log's actor column rendering an
 * em-dash on every row.
 */
export interface Employee {
  id: ID; // backend user.id
  employeeId?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  position?: string;
  /** Display name of the primary department, joined by the list endpoints. */
  department?: string;
  /** Every department, the primary one first, from the employee list. */
  departmentIds?: number[];
  /** Null when not set, absent when the caller may not see it. */
  hourlyRate?: number | null;
  maxHoursPerWeek?: number;
  skills?: string[];
  /** Override for the default rest-hours rule. */
  restHours?: number;
  roles?: string[];
  isActive: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
}

// Shift (including special shifts)

// Attendance tracking (clock-in / clock-out) types
export interface AttendanceRecord {
  id: ID;
  userId: ID;
  shiftAssignmentId?: ID | null;
  clockIn: string | Date;
  clockOut?: string | Date | null;
  /** The geofence that contained the punch; null when none was checked. */
  geofenceId?: ID | null;
  /** Where the record was opened: the employee's own device, a shared kiosk, or added by a reviewer. */
  source?: 'self' | 'kiosk' | 'manual';
  kioskDeviceId?: ID | null;
  status: 'pending' | 'approved' | 'rejected';
  reviewerId?: ID | null;
  reviewedAt?: string | Date | null;
  reviewNotes?: string | null;
  notes?: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface AttendanceCostEstimate {
  startDate: string;
  endDate: string;
  departmentId: number | null;
  plannedHours: number;
  plannedCost: number;
  actualHours: number;
  actualCost: number;
}

/** Hours of one person in a period; night and Sunday hours are part of the total. */
interface TimesheetLine {
  userId: number;
  fullName: string;
  ordinaryHours: number;
  overtimeHours: number;
  totalHours: number;
  nightHours: number;
  sundayHours: number;
}

export interface Timesheet {
  /** The closed period these hours are stored in, or null while it is open. */
  closedPeriodId: number | null;
  pendingRecords: number;
  lines: TimesheetLine[];
}

export interface AttendancePeriod {
  id: number;
  orgUnitId: number;
  orgUnitName: string;
  startDate: string;
  endDate: string;
  closedBy: number | null;
  closedAt: string;
}

// Schedule management types

// API Response types
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
    /** Sent on INTERNAL_ERROR: the id the fault is logged under. */
    requestId?: string;
  };
  meta?: {
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    hasNext?: boolean;
    hasPrev?: boolean;
  };
}

/** How a new account first signs in; exactly one, as `createUserBody` requires. */
export type InitialCredential = { password: string } | { sendInvitation: true };

/** An answer that may carry an invitation: `null` when it was emailed, otherwise the one-time link to hand over. */
export interface Invited {
  invitationLink?: string | null;
}

/** What a CSV import created. */
export interface CsvImportResult {
  inserted: number;
  /** One-time links to hand over; empty when the invitations were emailed. */
  invitationLinks?: Array<{ email: string; link: string }>;
}

// Authentication types
export interface LoginRequest {
  email: string;
  password: string;
  /** Second-factor code/assertion, or a recovery code; required when the account has 2FA enabled. */
  code?: string;
  /** Which enrolled method `code` is for. Defaults to 'totp' server-side when omitted. */
  methodType?: 'totp' | 'webauthn' | 'email';
  rememberMe?: boolean;
}

interface DepartmentCost {
  departmentId: number;
  departmentName: string;
  cost: number;
  /** The share of the cost plans that falls in the month; null without a plan. */
  target: number | null;
}

export interface DashboardStats {
  totalEmployees: number;
  activeSchedules: number;
  todayShifts: number;
  monthlyHours: number;
  /** Labor cost for the month; null when the caller lacks `report.read`. */
  monthlyCost: number | null;
  /** Departments with a cost or a plan this month; null under the same gate. */
  monthlyCostByDepartment: DepartmentCost[] | null;
  coverageRate: number;
}

interface AttentionUnderstaffedShift {
  id: number;
  date: string;
  startTime: string;
  endTime: string;
  departmentName: string;
  assignedStaff: number;
  minStaff: number;
}

interface AttentionPendingApproval {
  id: number;
  changeType: string;
  createdAt: string;
  ageHours: number;
}

/** A shortlist, not a report — see `GET /dashboard/attention-items`. */
export interface AttentionItems {
  understaffedShifts: {
    count: number;
    truncated: boolean;
    items: AttentionUnderstaffedShift[];
  };
  pendingApprovalsAging: {
    count: number;
    overDay: number;
    overTwoDays: number;
    overWeek: number;
    items: AttentionPendingApproval[];
  };
}


export interface Module {
  id: number;
  code: string;
  name: string;
  description: string | null;
  isEnabled: boolean;
  updatedAt: string;
}
