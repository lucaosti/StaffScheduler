/**
 * User preferences service.
 *
 * Wraps `/api/preferences/me` (update), `/api/preferences/me/limits`,
 * `/api/preferences/me/shifts` and, for a manager, `/api/preferences/{userId}`.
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
  /** Only a contract sets it; absent means no cap. */
  maxHoursPerDay?: number;
  /** Only a policy sets them; absent means no limit on the average. */
  averageHours?: Array<{ hours: number; weeks: number }>;
}

export const getMyWorkingTimeLimits = (): Promise<ApiResponse<WorkingTimeLimits>> =>
  apiClient.get<WorkingTimeLimits, '/preferences/me/limits'>('/preferences/me/limits');

interface PersonLimits {
  /** What is stored for the person, or null when nothing is. */
  preferences: UserPreferences | null;
  /** What applies to them today, and the layer it comes from. */
  limits: Record<
    Exclude<keyof WorkingTimeLimits, 'maxHoursPerDay' | 'averageHours'>,
    { value: number; source: 'policy' | 'contract' | 'person' | 'default' }
  >;
}

export type SavePersonLimitsBody = NonNullable<
  paths['/preferences/{userId}']['put']['requestBody']
>['content']['application/json'];

export const getPersonLimits = (userId: number): Promise<ApiResponse<PersonLimits>> =>
  apiClient.get<PersonLimits, '/preferences/{userId}'>('/preferences/{userId}', { params: { userId } });

export const savePersonLimits = (
  userId: number,
  body: SavePersonLimitsBody
): Promise<ApiResponse<UserPreferences>> =>
  apiClient.put<UserPreferences, '/preferences/{userId}'>('/preferences/{userId}', body, { params: { userId } });

export const updateMyPreferences = (
  input: UpsertPreferencesInput
): Promise<ApiResponse<UserPreferences>> =>
  apiClient.put<UserPreferences, '/preferences/me'>('/preferences/me', input);

export const getMyShiftPreferences = (): Promise<ApiResponse<ShiftPreferences>> =>
  apiClient.get<ShiftPreferences, '/preferences/me/shifts'>('/preferences/me/shifts');

export const updateMyShiftPreferences = (body: ShiftPreferences): Promise<ApiResponse<ShiftPreferences>> =>
  apiClient.put<ShiftPreferences, '/preferences/me/shifts'>('/preferences/me/shifts', body);
