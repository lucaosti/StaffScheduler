/**
 * The working-time limits in force for the current user and the shifts they
 * prefer or avoid (TanStack Query).
 *
 * The limits are read-only: they come from the contract, the policies and the
 * settings, all set by a manager.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ShiftPreferences } from '@staff-scheduler/shared';
import {
  getMyShiftPreferences,
  getMyWorkingTimeLimits,
  updateMyShiftPreferences,
  type WorkingTimeLimits,
} from '../services/preferencesService';

const shiftPreferencesKey = ['my-shift-preferences'];

export function useMyWorkingTimeLimitsQuery() {
  return useQuery({
    queryKey: ['my-working-time-limits'],
    queryFn: async (): Promise<WorkingTimeLimits> => (await getMyWorkingTimeLimits()).data!,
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
