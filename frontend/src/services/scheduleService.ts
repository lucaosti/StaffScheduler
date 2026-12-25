/**
 * Schedule Service
 *
 * API client for schedule management operations:
 *   - list/get schedules
 *   - create / update / duplicate / delete a schedule
 *   - generate / publish / archive a schedule
 *
 * This service is a pilot for the generated typed client (`../api/client`):
 * every call is checked at compile time against the OpenAPI contract, so a
 * wrong path, method or request body no longer compiles. The public function
 * signatures are unchanged, so existing call sites and tests keep working —
 * the typing lives inside the module.
 *
 * One real contract drift was fixed in the process: the create/update form
 * collected a `description` field, but the backend `createScheduleBody`
 * schema only accepts `notes`, so the value was silently dropped. The
 * `description` argument is now mapped to `notes` here, which is what the API
 * actually persists.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse, GenerationResult, ReplanProposal, Schedule, ScheduleWithShifts, SoftRuleBreach } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';

export type ScheduleFilters = NonNullable<paths['/schedules']['get']['parameters']['query']>;

interface CreateScheduleParams {
  name: string;
  /** Free-text note; persisted to the backend `notes` field (see module note). */
  description?: string;
  startDate: string;
  endDate: string;
  departmentId: number | string;
  notes?: string;
}

interface UpdateScheduleParams extends Partial<Omit<CreateScheduleParams, 'departmentId'>> {
  /** The schedule this one continues from; null lets the server choose. */
  previousScheduleId?: number | null;
}

interface PredecessorCandidate {
  id: number;
  name: string;
  startDate: string;
  endDate: string;
  status: Schedule['status'];
  /** The one the server uses while none is chosen. */
  isDefault: boolean;
}

/**
 * The `notes` value the contract persists: `notes` if given, else the legacy
 * `description` (see module note). Undefined when neither is present, so the
 * optional field is simply omitted.
 */
const resolveNotes = (params: Partial<CreateScheduleParams>): string | undefined =>
  params.notes ?? params.description;

export const getSchedules = (filters: ScheduleFilters = {}) =>
  apiClient.get<Schedule[], '/schedules'>('/schedules', { query: filters });

export const getScheduleWithShifts = (id: string | number) =>
  apiClient.get<ScheduleWithShifts, '/schedules/{id}/shifts'>('/schedules/{id}/shifts', {
    params: { id: Number(id) },
  });

export const createSchedule = (params: CreateScheduleParams): Promise<ApiResponse<Schedule>> =>
  apiClient.post<Schedule, '/schedules'>('/schedules', {
    name: params.name,
    startDate: params.startDate,
    endDate: params.endDate,
    departmentId: Number(params.departmentId),
    notes: resolveNotes(params),
  });

export const updateSchedule = (
  id: string | number,
  params: UpdateScheduleParams
): Promise<ApiResponse<Schedule>> =>
  apiClient.put<Schedule, '/schedules/{id}'>(
    '/schedules/{id}',
    {
      name: params.name,
      startDate: params.startDate,
      endDate: params.endDate,
      notes: resolveNotes(params),
      previousScheduleId: params.previousScheduleId,
    },
    { params: { id: Number(id) } }
  );

/** The schedules of the department this one could continue from, newest first. */
export const getPredecessorCandidates = (id: string | number): Promise<ApiResponse<PredecessorCandidate[]>> =>
  apiClient.get<PredecessorCandidate[], '/schedules/{id}/predecessor-candidates'>(
    '/schedules/{id}/predecessor-candidates',
    { params: { id: Number(id) } }
  );

/** Copies the schedule and its shifts, not the assignments, to another period. */
export const duplicateSchedule = (
  id: string | number,
  body: { name: string; startDate: string; endDate: string }
): Promise<ApiResponse<Schedule & { skippedShifts: number }>> =>
  apiClient.post<Schedule & { skippedShifts: number }, '/schedules/{id}/duplicate'>('/schedules/{id}/duplicate', body, {
    params: { id: Number(id) },
  });

export const deleteSchedule = (id: string | number) =>
  apiClient.delete<{ message: string }, '/schedules/{id}'>('/schedules/{id}', {
    params: { id: Number(id) },
  });

/**
 * Triggers optimization. When the backend job queue is enabled it returns
 * `202` with `{ jobId }` (poll {@link getOptimizationStatus}); without Redis it
 * runs synchronously and returns the result. The union return type reflects
 * both shapes so callers can branch on the presence of `jobId`.
 */
export const generateSchedule = (id: string | number) =>
  apiClient.post<GenerationResult | OptimizationEnqueued, '/schedules/{id}/generate'>(
    '/schedules/{id}/generate',
    undefined,
    { params: { id: Number(id) } }
  );

interface OptimizationEnqueued {
  jobId: string;
  scheduleId: number;
  state: string;
}

export interface OptimizationStatus {
  jobId: string;
  state: 'waiting' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  progress: number;
  result?: GenerationResult;
  failedReason?: string;
  /** True once a running job has exceeded the time it can legitimately take. */
  overdue: boolean;
}

/** Reads the status/progress/result of a schedule's optimization job. */
export const getOptimizationStatus = (id: string | number) =>
  apiClient.get<OptimizationStatus, '/schedules/{id}/optimization'>('/schedules/{id}/optimization', {
    params: { id: Number(id) },
  });

/** The soft rules the live assignments of a schedule break. */
export const getSoftRuleBreaches = (id: string | number) =>
  apiClient.get<SoftRuleBreach[], '/schedules/{id}/soft-rule-breaches'>('/schedules/{id}/soft-rule-breaches', {
    params: { id: Number(id) },
  });

/** The re-plans of a published schedule, newest first; at most one is pending. */
export const getReplanProposals = (id: string | number) =>
  apiClient.get<ReplanProposal[], '/schedules/{id}/replan-proposals'>('/schedules/{id}/replan-proposals', {
    params: { id: Number(id) },
  });

export const applyReplanProposal = (id: string | number, proposalId: number, reason?: string) =>
  apiClient.post<unknown, '/schedules/{id}/replan-proposals/{proposalId}/apply'>(
    '/schedules/{id}/replan-proposals/{proposalId}/apply',
    { reason },
    { params: { id: Number(id), proposalId } }
  );

export const rejectReplanProposal = (id: string | number, proposalId: number, reason?: string) =>
  apiClient.post<unknown, '/schedules/{id}/replan-proposals/{proposalId}/reject'>(
    '/schedules/{id}/replan-proposals/{proposalId}/reject',
    { reason },
    { params: { id: Number(id), proposalId } }
  );

/** Stops a schedule's optimization job; a running one ends as `cancelled` shortly after. */
export const cancelOptimization = (id: string | number) =>
  apiClient.delete<{ state: 'cancelled' | 'cancelling' }, '/schedules/{id}/optimization'>('/schedules/{id}/optimization', {
    params: { id: Number(id) },
  });

export const publishSchedule = (id: string | number) =>
  apiClient.patch<Schedule, '/schedules/{id}/publish'>('/schedules/{id}/publish', undefined, {
    params: { id: Number(id) },
  });

export const archiveSchedule = (id: string | number) =>
  apiClient.patch<Schedule, '/schedules/{id}/archive'>('/schedules/{id}/archive', undefined, {
    params: { id: Number(id) },
  });
