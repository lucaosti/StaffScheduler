/**
 * Attendance service — wraps the `/api/attendance` endpoints (clock in/out,
 * the record list, approval decisions and the cost estimate).
 *
 * Routed through the generated client so path, method, body and query are all
 * checked against the OpenAPI contract at compile time; the filter and body
 * types are derived from it rather than retyped. See `departmentService` for
 * the full rationale, and `employeeService` for what hand-mirrored payload
 * types have cost in this codebase.
 *
 * WHY THE `notes ? { notes } : {}` DANCE IS GONE: the four action endpoints
 * take an all-optional body, so `{}` and `{ notes }` are equally valid and the
 * conditional was expressing nothing. Passing the object directly lets the
 * derived body type carry the optionality, and the client omits the field when
 * it is undefined.
 *
 * `AttendanceRecord` and `AttendanceCostEstimate` stay hand-written: neither is
 * declared in `packages/shared/src/domain.ts` yet, so there is nothing to
 * derive the response shapes from.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse, AttendancePeriod, AttendanceRecord, AttendanceCostEstimate, Timesheet } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';
import { API_BASE_URL, handleResponse, reportUnreachable } from './apiUtils';

export type AttendanceFilters = NonNullable<paths['/attendance']['get']['parameters']['query']>;
export type CostEstimateParams = NonNullable<
  paths['/attendance/cost-estimate']['get']['parameters']['query']
>;

type NotesBody = NonNullable<
  paths['/attendance/clock-in']['post']['requestBody']
>['content']['application/json'];

export const clockIn = (
  notes?: string,
  location?: { latitude: number; longitude: number }
): Promise<ApiResponse<AttendanceRecord>> =>
  apiClient.post<AttendanceRecord, '/attendance/clock-in'>('/attendance/clock-in', {
    notes,
    latitude: location?.latitude,
    longitude: location?.longitude,
  } satisfies NotesBody);

export const clockOut = (
  id: number | string,
  notes?: string
): Promise<ApiResponse<AttendanceRecord>> =>
  apiClient.post<AttendanceRecord, '/attendance/{id}/clock-out'>(
    '/attendance/{id}/clock-out',
    { notes },
    { params: { id: Number(id) } }
  );

export const getAttendanceRecords = (
  filters: AttendanceFilters = {}
): Promise<ApiResponse<AttendanceRecord[]>> =>
  apiClient.get<AttendanceRecord[], '/attendance'>('/attendance', { query: filters });

export const approveAttendance = (
  id: number | string,
  notes?: string
): Promise<ApiResponse<AttendanceRecord>> =>
  apiClient.post<AttendanceRecord, '/attendance/{id}/approve'>(
    '/attendance/{id}/approve',
    { notes },
    { params: { id: Number(id) } }
  );

export const rejectAttendance = (
  id: number | string,
  notes?: string
): Promise<ApiResponse<AttendanceRecord>> =>
  apiClient.post<AttendanceRecord, '/attendance/{id}/reject'>(
    '/attendance/{id}/reject',
    { notes },
    { params: { id: Number(id) } }
  );

export type AttendanceCorrection =
  paths['/attendance/{id}/correct']['post']['requestBody']['content']['application/json'];

export const correctAttendance = (
  id: number | string,
  correction: AttendanceCorrection
): Promise<ApiResponse<AttendanceRecord>> =>
  apiClient.post<AttendanceRecord, '/attendance/{id}/correct'>(
    '/attendance/{id}/correct',
    correction,
    { params: { id: Number(id) } }
  );

/** Adds the record of a person who forgot to punch. */
export const addAttendance = (
  record: paths['/attendance']['post']['requestBody']['content']['application/json']
): Promise<ApiResponse<AttendanceRecord>> =>
  apiClient.post<AttendanceRecord, '/attendance'>('/attendance', record);

export interface KioskPunchResult {
  action: 'clocked_in' | 'clocked_out';
  employeeName: string;
  record: AttendanceRecord;
}

/**
 * Not routed through `apiClient`: the kiosk punch is authenticated by a
 * device token (`X-Kiosk-Token`), not a user session, so it must not carry
 * the Authorization header `apiClient`/`getAuthHeaders` attaches — a shared
 * kiosk has no signed-in user for that header to name.
 */
export const punchKiosk = (
  kioskToken: string,
  employeeId: string
): Promise<ApiResponse<KioskPunchResult>> =>
  fetch(`${API_BASE_URL}/attendance/kiosk/punch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Kiosk-Token': kioskToken },
    body: JSON.stringify({ employeeId }),
  }).catch(reportUnreachable).then((response) => handleResponse<KioskPunchResult>(response));

export const getCostEstimate = (
  params: CostEstimateParams
): Promise<ApiResponse<AttendanceCostEstimate>> =>
  apiClient.get<AttendanceCostEstimate, '/attendance/cost-estimate'>(
    '/attendance/cost-estimate',
    { query: params }
  );

/** An org unit and the days of a period. */
export type PeriodInput =
  paths['/attendance/periods']['post']['requestBody']['content']['application/json'];

export const getTimesheet = (period: PeriodInput): Promise<ApiResponse<Timesheet>> =>
  apiClient.get<Timesheet, '/attendance/timesheet'>('/attendance/timesheet', { query: period });

export const getClosedPeriods = (): Promise<ApiResponse<AttendancePeriod[]>> =>
  apiClient.get<AttendancePeriod[], '/attendance/periods'>('/attendance/periods');

export const closePeriod = (period: PeriodInput): Promise<ApiResponse<AttendancePeriod>> =>
  apiClient.post<AttendancePeriod, '/attendance/periods'>('/attendance/periods', period);

export const reopenPeriod = (id: number): Promise<ApiResponse<void>> =>
  apiClient.delete<void, '/attendance/periods/{id}'>('/attendance/periods/{id}', { params: { id } });
