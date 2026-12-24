/**
 * Departments as server state on their own.
 *
 * WHY SEPARATE FROM `useShiftsPageData`. That hook fetches shifts, schedules
 * and departments together because the shifts page needs all three at once. A
 * page that needs only the department list would pay for the other two, and
 * one of them — every shift in the system — is the expensive one.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  addDepartmentMember,
  createDepartment,
  deleteDepartment,
  getDepartments,
  removeDepartmentMember,
  updateDepartment,
  type CreateDepartmentData,
} from '../services/departmentService';
import type { Department } from '../types';

export function useDepartmentsQuery(enabled = true) {
  return useQuery({
    queryKey: ['departments'],
    queryFn: async (): Promise<Department[]> => (await getDepartments()).data ?? [],
    enabled,
  });
}

/**
 * A department and its members decide what most other pages list, count and
 * allow, so a change marks the whole cache stale. Only what is on screen is
 * fetched again.
 */
function useDepartmentMutation<T>(mutationFn: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({ mutationFn, onSuccess: () => queryClient.invalidateQueries() });
}

/** Create a department, or update the one given. */
export const useSaveDepartment = (id?: number) =>
  useDepartmentMutation((data: CreateDepartmentData) =>
    id === undefined ? createDepartment(data) : updateDepartment(id, data)
  );

export const useDeleteDepartment = () => useDepartmentMutation((id: number) => deleteDepartment(id));

export const useAddDepartmentMember = (departmentId: number) =>
  useDepartmentMutation((userId: number) => addDepartmentMember(departmentId, userId));

export const useRemoveDepartmentMember = (departmentId: number) =>
  useDepartmentMutation((userId: number) => removeDepartmentMember(departmentId, userId));
