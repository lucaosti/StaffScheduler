/**
 * Reports client.
 *
 * Routed through the generated client so path, method and query are checked
 * against the OpenAPI contract at compile time. See `departmentService` for
 * the full rationale.
 *
 * The response row types stay hand-written: report projections are computed
 * shapes, not domain entities in `packages/shared/src/domain.ts`, so there is
 * nothing to derive them from.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse } from '../types';
import { apiClient } from '../api/client';

export interface HoursWorkedRow {
  userId: number;
  fullName: string;
  hours: number;
}

export interface CostByDepartmentRow {
  departmentId: number;
  departmentName: string;
  hours: number;
  cost: number;
  withoutRate: number;
}

export interface FairnessReport {
  scheduleId: number;
  perUser: HoursWorkedRow[];
  stats: { count: number; min: number; max: number; mean: number; stddev: number };
}

export const hoursWorked = (
  startDate: string,
  endDate: string,
  departmentId?: number
): Promise<ApiResponse<HoursWorkedRow[]>> =>
  apiClient.get<HoursWorkedRow[], '/reports/hours-worked'>('/reports/hours-worked', {
    query: { startDate, endDate, departmentId },
  });

export const costByDepartment = (
  startDate: string,
  endDate: string
): Promise<ApiResponse<CostByDepartmentRow[]>> =>
  apiClient.get<CostByDepartmentRow[], '/reports/cost-by-department'>(
    '/reports/cost-by-department',
    { query: { startDate, endDate } }
  );

export const fairnessReport = (scheduleId: number): Promise<ApiResponse<FairnessReport>> =>
  apiClient.get<FairnessReport, '/reports/fairness/{scheduleId}'>('/reports/fairness/{scheduleId}', {
    params: { scheduleId },
  });

interface AttendanceAnomaly {
  attendanceRecordId: number;
  userId: number;
  fullName: string;
  type: 'late_clock_in' | 'missing_clock_out' | 'early_clock_out' | 'unmatched_punch';
  /** Minutes from the start or end of the shift; null where that means nothing. */
  minutes: number | null;
  clockIn: string;
  clockOut: string | null;
}

interface ViolationsPerDayRow {
  date: string;
  code: string;
  count: number;
}

interface SkillGapEntry {
  skillId: number;
  skillName: string;
  demand: number;
  supply: number;
  gap: number;
}

export const attendanceAnomalies = (startDate: string, endDate: string): Promise<ApiResponse<AttendanceAnomaly[]>> =>
  apiClient.get<AttendanceAnomaly[], '/reports/attendance-anomalies'>('/reports/attendance-anomalies', {
    query: { startDate, endDate },
  });

export const violationsPerDay = (startDate: string, endDate: string): Promise<ApiResponse<ViolationsPerDayRow[]>> =>
  apiClient.get<ViolationsPerDayRow[], '/reports/compliance-violations-trend'>(
    '/reports/compliance-violations-trend',
    { query: { startDate, endDate } }
  );

export const skillGap = (
  departmentId: number,
  start: string,
  end: string
): Promise<ApiResponse<{ entries: SkillGapEntry[] }>> =>
  apiClient.get<{ entries: SkillGapEntry[] }, '/skill-gap'>('/skill-gap', {
    query: { departmentId, start, end },
  });
