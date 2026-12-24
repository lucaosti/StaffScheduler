/**
 * Time-off server-state hooks (TanStack Query).
 *
 * The approver's queue and the caller's own requests are separate queries with
 * separate keys, because they answer different questions and a manager sees
 * both at once — folding them together would mean one refetch could not
 * distinguish "my request changed" from "someone else's did".
 *
 * Every mutation invalidates both. A recorded absence also opens the shifts it
 * covers, hence the schedule views. Decisions live in usePendingApprovals.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TimeOffRequest, Unavailability } from '../types';
import { invalidateScheduleDependents } from './useSchedulePage';
import {
  cancelTimeOff,
  createTimeOffRequest,
  declareUnavailability,
  getLeaveUsage,
  getTimeOffRequests,
  getUnavailability,
  LeaveUsageQuery,
  removeUnavailability,
  TimeOffFilters,
} from '../services/timeOffService';

export const timeOffKeys = {
  all: ['time-off'] as const,
  list: (filters: TimeOffFilters) => ['time-off', filters] as const,
};

export function useTimeOffQuery(filters: TimeOffFilters = {}, enabled = true) {
  return useQuery({
    queryKey: timeOffKeys.list(filters),
    queryFn: async (): Promise<TimeOffRequest[]> =>
      (await getTimeOffRequests(filters)).data ?? [],
    enabled,
  });
}

/** What a period would use of the leave of each year it touches. */
export function useLeaveUsageQuery(query: LeaveUsageQuery, enabled: boolean) {
  return useQuery({
    queryKey: ['time-off', 'leave', query],
    queryFn: async () => (await getLeaveUsage(query)).data ?? [],
    enabled,
  });
}

export function useTimeOffMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: timeOffKeys.all });

  return {
    request: useMutation({
      mutationFn: (body: Parameters<typeof createTimeOffRequest>[0]) =>
        createTimeOffRequest(body),
      onSuccess: () => Promise.all([invalidate(), invalidateScheduleDependents(queryClient)]),
    }),
    cancel: useMutation({
      mutationFn: (id: number) => cancelTimeOff(id),
      // Withdrawn leave makes the person available again.
      onSuccess: () => Promise.all([invalidate(), invalidateScheduleDependents(queryClient)]),
    }),
  };
}

/** Under the time-off key, because an approved request may take a declaration over. */
export function useUnavailabilityQuery() {
  return useQuery({
    queryKey: [...timeOffKeys.all, 'unavailability'] as const,
    queryFn: async (): Promise<Unavailability[]> => (await getUnavailability()).data ?? [],
  });
}

export function useUnavailabilityMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: timeOffKeys.all }),
      invalidateScheduleDependents(queryClient),
    ]);

  return {
    declare: useMutation({
      mutationFn: (body: Parameters<typeof declareUnavailability>[0]) => declareUnavailability(body),
      onSuccess,
    }),
    remove: useMutation({ mutationFn: (id: number) => removeUnavailability(id), onSuccess }),
  };
}
