/**
 * Employment contract service — wraps `/api/employment-contracts`.
 *
 * These carry the working-time limits the optimizer enforces as HARD
 * constraints, and they are legally bounded in most jurisdictions. Reads take
 * `employee.read`, writes `preferences.manage` — the same permission that
 * guards setting someone's limits directly, deliberately, because moving a
 * person onto a different contract IS setting their limits.
 *
 * The types are declared here rather than in the shared package: neither is in
 * `domain.ts` yet, so there is nothing to derive from.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';

/** `null` on a limit means "this contract does not constrain it". */
export interface EmploymentContract {
  id: number;
  name: string;
  description: string | null;
  isActive: boolean;
  maxHoursPerWeek: number | null;
  minHoursPerWeek: number | null;
  maxHoursPerDay: number | null;
  maxConsecutiveDays: number | null;
  minHoursBetweenShifts: number | null;
  minConsecutiveDaysOff: number | null;
  minDaysOffPerPeriod: number | null;
  /** People on it normally work at night. */
  nightWork: boolean;
}

export interface ContractAssignment {
  id: number;
  userId: number;
  contractId: number;
  contractName: string;
  effectiveFrom: string;
  /** `null` means open-ended: in force until something replaces it. */
  effectiveTo: string | null;
}

/** Vacation days a year, from `year` until the next entry. */
export type LeaveEntitlement = NonNullable<
  paths['/employment-contracts/users/{userId}/leave']['put']['requestBody']
>['content']['application/json'];

type CreateBody = NonNullable<
  paths['/employment-contracts']['post']['requestBody']
>['content']['application/json'];
type UpdateBody = NonNullable<
  paths['/employment-contracts/{id}']['put']['requestBody']
>['content']['application/json'];
export type AssignContractInput = NonNullable<
  paths['/employment-contracts/users/{userId}']['post']['requestBody']
>['content']['application/json'];

export const getContracts = (): Promise<ApiResponse<EmploymentContract[]>> =>
  apiClient.get<EmploymentContract[], '/employment-contracts'>('/employment-contracts');

export const createContract = (body: CreateBody): Promise<ApiResponse<EmploymentContract>> =>
  apiClient.post<EmploymentContract, '/employment-contracts'>('/employment-contracts', body);

export const updateContract = (
  id: number,
  body: UpdateBody
): Promise<ApiResponse<EmploymentContract>> =>
  apiClient.put<EmploymentContract, '/employment-contracts/{id}'>(
    '/employment-contracts/{id}',
    body,
    { params: { id } }
  );

export const getUserContracts = (
  userId: number
): Promise<ApiResponse<ContractAssignment[]>> =>
  apiClient.get<ContractAssignment[], '/employment-contracts/users/{userId}'>(
    '/employment-contracts/users/{userId}',
    { params: { userId } }
  );

export const getLeaveEntitlements = (userId: number): Promise<ApiResponse<LeaveEntitlement[]>> =>
  apiClient.get<LeaveEntitlement[], '/employment-contracts/users/{userId}/leave'>(
    '/employment-contracts/users/{userId}/leave',
    { params: { userId } }
  );

export const setLeaveEntitlement = (
  userId: number,
  body: LeaveEntitlement
): Promise<ApiResponse<LeaveEntitlement[]>> =>
  apiClient.put<LeaveEntitlement[], '/employment-contracts/users/{userId}/leave'>(
    '/employment-contracts/users/{userId}/leave',
    body,
    { params: { userId } }
  );

export const assignContract = (
  userId: number,
  body: AssignContractInput
): Promise<ApiResponse<ContractAssignment>> =>
  apiClient.post<ContractAssignment, '/employment-contracts/users/{userId}'>(
    '/employment-contracts/users/{userId}',
    body,
    { params: { userId } }
  );

export const correctUserContract = (
  userId: number,
  id: number,
  body: AssignContractInput
): Promise<ApiResponse<ContractAssignment>> =>
  apiClient.put<ContractAssignment, '/employment-contracts/users/{userId}/{id}'>(
    '/employment-contracts/users/{userId}/{id}',
    body,
    { params: { userId, id } }
  );

export const removeUserContract = (userId: number, id: number): Promise<ApiResponse<null>> =>
  apiClient.delete<null, '/employment-contracts/users/{userId}/{id}'>(
    '/employment-contracts/users/{userId}/{id}',
    { params: { userId, id } }
  );
