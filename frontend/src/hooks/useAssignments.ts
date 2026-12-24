/**
 * Assignment server-state hooks (TanStack Query).
 *
 * Every mutation invalidates the whole assignment key rather than patching one
 * cached row. An assignment changing status changes what the OTHER rows on the
 * same shift mean — a shift one person declines may now be short-staffed — and
 * a surgical cache update would leave the screen internally consistent and
 * wrong.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AvailableEmployee, ShiftAssignment } from '../types';
import type { DateRange } from '../components/DateRangeFields';
import { schedulePageKey } from './useSchedulePage';
import {
  AssignmentFilters,
  completeAssignment,
  confirmAssignment,
  createAssignment,
  declineAssignment,
  deleteAssignment,
  getAssignments,
  getAvailableEmployees,
  getMyAssignments,
} from '../services/assignmentService';

const assignmentKeys = {
  all: ['assignments'] as const,
  mine: (userId: number, range?: DateRange) => ['assignments', 'mine', userId, range] as const,
  list: (filters: AssignmentFilters) => ['assignments', filters] as const,
  available: (shiftId: number) => ['assignments', 'available', shiftId] as const,
};

export function useAssignmentsQuery(filters: AssignmentFilters, enabled = true) {
  return useQuery({
    queryKey: assignmentKeys.list(filters),
    queryFn: async (): Promise<ShiftAssignment[]> => (await getAssignments(filters)).data ?? [],
    enabled,
  });
}

/**
 * The caller's own assignments.
 *
 * A different endpoint from the planner's listing, not a filtered form of it:
 * `GET /assignments` is gated on `assignment.manage`, which an ordinary
 * employee does not hold, while `GET /assignments/user/{id}` lets someone read
 * their own. Reaching for the collection with a `userId` filter looks
 * equivalent and fails for precisely the audience this serves.
 */
export function useMyAssignmentsQuery(userId: number | null, range?: DateRange) {
  return useQuery({
    queryKey: assignmentKeys.mine(userId ?? 0, range),
    queryFn: async (): Promise<ShiftAssignment[]> =>
      (await getMyAssignments(userId as number, range)).data ?? [],
    enabled: userId !== null,
  });
}

/**
 * Who could be put on this shift, and why the others cannot.
 *
 * Gated with `enabled` rather than a conditional effect: the picker is only
 * open some of the time, and asking the server who is available for a shift
 * nobody is looking at is work for an answer nobody reads.
 */
export function useAvailableEmployeesQuery(shiftId: number | null) {
  return useQuery({
    queryKey: assignmentKeys.available(shiftId ?? 0),
    queryFn: async (): Promise<AvailableEmployee[]> =>
      (await getAvailableEmployees(shiftId as number)).data ?? [],
    enabled: shiftId !== null,
    // The answer disables people, and a limit, an absence or a skill changed on another page alters it.
    staleTime: 0,
  });
}

export function useAssignmentMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    // Two caches hold the same underlying assignment rows: this feature's own
    // ['assignments'] key, and the Schedule page's composite ['schedule-page']
    // query (useSchedulePage.ts), which flattens assignments out of
    // getScheduleWithShifts independently. Without invalidating both, staffing
    // a shift from here leaves the Schedule page's grid showing stale data
    // until its own staleTime lapses.
    queryClient.invalidateQueries({ queryKey: assignmentKeys.all });
    queryClient.invalidateQueries({ queryKey: schedulePageKey });
  };

  return {
    create: useMutation({
      mutationFn: (body: { shiftId: number; userId: number; notes?: string }) =>
        createAssignment(body),
      onSuccess: invalidate,
    }),
    remove: useMutation({ mutationFn: (id: number) => deleteAssignment(id), onSuccess: invalidate }),
    confirm: useMutation({
      mutationFn: (id: number) => confirmAssignment(id),
      onSuccess: invalidate,
    }),
    decline: useMutation({
      mutationFn: (id: number) => declineAssignment(id),
      onSuccess: invalidate,
    }),
    complete: useMutation({
      mutationFn: (id: number) => completeAssignment(id),
      onSuccess: invalidate,
    }),
  };
}
