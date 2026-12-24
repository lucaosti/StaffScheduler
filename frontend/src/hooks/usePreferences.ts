/**
 * Working-time limits (TanStack Query): those in force for the caller, read-only,
 * and those a manager sets for a person.
 *
 * The caller's come from the contract, the policies and the settings, all
 * set by a manager.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getMyWorkingTimeLimits,
  getPersonLimits,
  savePersonLimits,
  type SavePersonLimitsBody,
  type WorkingTimeLimits,
} from '../services/preferencesService';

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
