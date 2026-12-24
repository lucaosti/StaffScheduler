/**
 * Preferences (TanStack Query): the caller's working-time limits, read-only, and
 * the shifts they prefer or avoid; and the limits a manager sets for a person.
 *
 * The caller's limits come from the contract, the policies and the settings, all
 * set by a manager.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ShiftPreferences } from '@staff-scheduler/shared';
import {
  getMyShiftPreferences,
  getMyWorkingTimeLimits,
  getPersonLimits,
  savePersonLimits,
  updateMyShiftPreferences,
  type SavePersonLimitsBody,
  type WorkingTimeLimits,
} from '../services/preferencesService';

const shiftPreferencesKey = ['my-shift-preferences'];

export function useMyWorkingTimeLimitsQuery() {
  return useQuery({
    queryKey: ['my-working-time-limits'],
    queryFn: async (): Promise<WorkingTimeLimits> => (await getMyWorkingTimeLimits()).data!,
  });
}

const personLimitsKey = (userId: number) => ['person-limits', userId] as const;

/** What is stored for a person, and the limits that apply to them today. */
export function usePersonLimitsQuery(userId: number) {
  return useQuery({
    queryKey: personLimitsKey(userId),
    queryFn: async () => (await getPersonLimits(userId)).data!,
    // A contract or a policy changed on another page changes the answer.
    staleTime: 0,
  });
}

export function useSavePersonLimits(userId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: SavePersonLimitsBody) => savePersonLimits(userId, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: personLimitsKey(userId) }),
  });
}

export function useMyShiftPreferencesQuery() {
  return useQuery({
    queryKey: shiftPreferencesKey,
    queryFn: async (): Promise<ShiftPreferences> => (await getMyShiftPreferences()).data!,
  });
}

export function useSaveMyShiftPreferences() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateMyShiftPreferences,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: shiftPreferencesKey }),
  });
}
