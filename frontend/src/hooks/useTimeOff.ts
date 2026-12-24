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
import type { TimeOffRequest } from '../types';
import { invalidateScheduleDependents } from './useSchedulePage';
import {
  cancelTimeOff,
  createTimeOffRequest,
  getLeaveUsage,
  getTimeOffRequests,
  LeaveUsageQuery,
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
    cancel: useMutation({ mutationFn: (id: number) => cancelTimeOff(id), onSuccess: invalidate }),
  };
}
