/**
 * Attendance server-state hooks (TanStack Query).
 *
 * The Attendance page reads three things — the current user's records, the
 * approval queue (only for approvers), and a cost estimate (only for cost
 * readers) — and mutates them via clock-in/out, approve/reject and add/correct. Previously
 * each was a hand-written load with its own flags and every action re-invoked
 * `load()`/`loadCost()` by hand. These hooks turn that into queries gated by
 * permission (`enabled`) plus mutations that invalidate the attendance keys, so
 * one action refreshes exactly the affected data.
 *
 * The cost query tolerates failure (a 404 means the payroll module is off): the
 * caller shows "panel not available" from the query's error, not a global banner.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AttendancePeriod, AttendanceRecord, AttendanceCostEstimate, Timesheet } from '../types';
import {
  clockIn,
  clockOut,
  getAttendanceRecords,
  approveAttendance,
  rejectAttendance,
  addAttendance,
  correctAttendance,
  getCostEstimate,
  getTimesheet,
  getClosedPeriods,
  closePeriod,
  reopenPeriod,
  type AttendanceCorrection,
  type AttendanceFilters,
  type PeriodInput,
} from '../services/attendanceService';

const attendanceKeys = {
  all: ['attendance'] as const,
  records: (filters: AttendanceFilters) => ['attendance', 'records', filters] as const,
  review: (filters: AttendanceFilters) => ['attendance', 'review', filters] as const,
  cost: (startDate: string, endDate: string) => ['attendance', 'cost', startDate, endDate] as const,
  timesheet: (period: PeriodInput) => ['attendance', 'timesheet', period] as const,
  periods: ['attendance', 'periods'] as const,
};

/** The attendance records of one user, the current one. */
export function useMyAttendanceQuery(filters: AttendanceFilters) {
  return useQuery({
    queryKey: attendanceKeys.records(filters),
    queryFn: async (): Promise<AttendanceRecord[]> => {
      const res = await getAttendanceRecords(filters);
      return res.data ?? [];
    },
  });
}

/** The records a reviewer can act on; only fetched for approvers. */
export function useAttendanceReviewQuery(enabled: boolean, filters: AttendanceFilters) {
  return useQuery({
    queryKey: attendanceKeys.review(filters),
    queryFn: async (): Promise<AttendanceRecord[]> => {
      const res = await getAttendanceRecords(filters);
      return res.data ?? [];
    },
    enabled,
  });
}

/** Cost estimate over a window; only fetched for cost readers. Failure = panel off. */
export function useAttendanceCostQuery(enabled: boolean, startDate: string, endDate: string) {
  return useQuery({
    queryKey: attendanceKeys.cost(startDate, endDate),
    queryFn: async (): Promise<AttendanceCostEstimate | null> => {
      const res = await getCostEstimate({ startDate, endDate });
      return res.data ?? null;
    },
    enabled,
  });
}

/** The hours of a unit; only fetched once a unit and a valid range are chosen. */
export function useTimesheetQuery(period: PeriodInput) {
  return useQuery({
    queryKey: attendanceKeys.timesheet(period),
    queryFn: async (): Promise<Timesheet | null> => (await getTimesheet(period)).data ?? null,
    enabled: period.orgUnitId > 0 && period.startDate !== '' && period.startDate <= period.endDate,
  });
}

export function useClosedPeriodsQuery() {
  return useQuery({
    queryKey: attendanceKeys.periods,
    queryFn: async (): Promise<AttendancePeriod[]> => (await getClosedPeriods()).data ?? [],
  });
}

/** Clock-in / clock-out / approve / reject / add / correct — each invalidates attendance data. */
export function useAttendanceMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: attendanceKeys.all });

  const clockInMutation = useMutation({
    mutationFn: (location?: { latitude: number; longitude: number }) => clockIn(undefined, location),
    onSuccess: invalidate,
  });
  const clockOutMutation = useMutation({
    mutationFn: (id: number | string) => clockOut(id),
    onSuccess: invalidate,
  });
  const decisionMutation = useMutation({
    mutationFn: ({ id, decision }: { id: number | string; decision: 'approve' | 'reject' }) =>
      decision === 'approve' ? approveAttendance(id) : rejectAttendance(id),
    onSuccess: invalidate,
  });
  /** Corrects the record with this id; without one, adds a record for the person. */
  const saveMutation = useMutation({
    mutationFn: ({ id, userId, times }: { id?: number | string; userId: number; times: AttendanceCorrection }) =>
      id === undefined ? addAttendance({ userId, ...times }) : correctAttendance(id, times),
    onSuccess: invalidate,
  });

  return { clockInMutation, clockOutMutation, decisionMutation, saveMutation };
}

/** Closing and reopening a period, which also changes what can be corrected. */
export function usePeriodMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: attendanceKeys.all });
  const closeMutation = useMutation({ mutationFn: closePeriod, onSuccess: invalidate });
  const reopenMutation = useMutation({ mutationFn: reopenPeriod, onSuccess: invalidate });
  return { closeMutation, reopenMutation };
}
