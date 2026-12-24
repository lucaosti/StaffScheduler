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
