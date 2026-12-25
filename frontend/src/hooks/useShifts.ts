/**
 * Shifts server-state hooks (TanStack Query).
 *
 * The mutations refresh every view that shows shifts, not only the one that
 * made the change.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Shift } from '../types';
import type { DateRange } from '../components/DateRangeFields';
import * as shiftService from '../services/shiftService';
import { ApiError } from '../services/apiUtils';
import { invalidateScheduleDependents } from './useSchedulePage';

const shiftsPageKey = ['shifts-page'] as const;

/** The shifts of some days, of one department or of all. The server applies both filters. */
export function useShiftsInRange(
  range: DateRange & { departmentId?: number },
  enabled = true
) {
  return useQuery({
    queryKey: ['shifts-range', range] as const,
    enabled,
    queryFn: async (): Promise<Shift[]> => {
      const response = await shiftService.getShifts(range);
      if (!response.success || !response.data) {
        throw new ApiError(response.error?.message ?? 'Failed to load shifts', 500);
      }
      return response.data;
    },
  });
}

/** One shift with its required skills; nothing is fetched without an id. */
export function useShift(shiftId?: string | number) {
  return useQuery({
    queryKey: [...shiftsPageKey, 'shift', shiftId] as const,
    enabled: shiftId !== undefined,
    queryFn: async () => (await shiftService.getShift(shiftId!)).data!,
  });
}

type SaveShiftInput =
  | { id: string | number; data: shiftService.UpdateShiftData }
  | { id?: undefined; data: shiftService.CreateShiftData };

export function useDeleteShift() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string | number) => shiftService.deleteShift(id),
    onSuccess: () => invalidateScheduleDependents(queryClient),
  });
}

/** Create (no id) or update (with id) a shift; refreshes every view that shows shifts. */
export function useSaveShift() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveShiftInput) =>
      input.id !== undefined
        ? shiftService.updateShift(input.id, input.data)
        : shiftService.createShift(input.data),
    onSuccess: () => invalidateScheduleDependents(queryClient),
  });
}
