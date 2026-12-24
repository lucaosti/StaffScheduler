/**
 * User preferences service.
 *
 * Wraps `GET /api/preferences/me/limits`, `PUT /api/preferences/me` and
 * `/api/preferences/me/shifts`.
 *
 * Routed through the generated client so path, method and body are checked
 * against the OpenAPI contract at compile time; the request body is derived
 * from it rather than retyped, for the reasons set out in `employeeService`.
 *
 * `UserPreferences` stays hand-written: preferences are not among the domain
 * entities declared in `packages/shared/src/domain.ts`, so there is nothing to
 * derive the response shape from yet.
 *
 * @author Luca Ostinelli
 */

import type { ShiftPreferences } from '@staff-scheduler/shared';
import { ApiResponse } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';

export interface UserPreferences {
  userId: number;
  maxHoursPerWeek: number;
  minHoursPerWeek: number;
  maxConsecutiveDays: number;
  notes: string | null;
  updatedAt: string;
}

export type UpsertPreferencesInput = NonNullable<
  paths['/preferences/me']['put']['requestBody']
>['content']['application/json'];

/** The limits every schedule check applies to the caller today. */
export interface WorkingTimeLimits {
  maxHoursPerWeek: number;
  maxConsecutiveDays: number;
  minRestHoursBetweenShifts: number;
}

export const getMyWorkingTimeLimits = (): Promise<ApiResponse<WorkingTimeLimits>> =>
  apiClient.get<WorkingTimeLimits, '/preferences/me/limits'>('/preferences/me/limits');

export const updateMyPreferences = (
  input: UpsertPreferencesInput
): Promise<ApiResponse<UserPreferences>> =>
  apiClient.put<UserPreferences, '/preferences/me'>('/preferences/me', input);

export const getMyShiftPreferences = (): Promise<ApiResponse<ShiftPreferences>> =>
  apiClient.get<ShiftPreferences, '/preferences/me/shifts'>('/preferences/me/shifts');

export const updateMyShiftPreferences = (body: ShiftPreferences): Promise<ApiResponse<ShiftPreferences>> =>
  apiClient.put<ShiftPreferences, '/preferences/me/shifts'>('/preferences/me/shifts', body);
