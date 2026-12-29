/**
 * Departments as server state, and the one a page shows.
 *
 * @author Luca Ostinelli
 */

import { useState } from 'react';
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
    queryFn: async (): Promise<Department[]> => {
      const response = await getDepartments();
      if (response.success === false) throw new Error(response.error?.message);
      return response.data ?? [];
    },
    enabled,
  });
}

/** With more departments than this, a page that lists shifts asks for one first: it reads the shifts of each. */
const DEPARTMENTS_SHOWN_TOGETHER = 20;
const NO_DEPARTMENTS: Department[] = [];

/** The department chosen on a page, for `DepartmentFilter`; `canRead` says whether its lists may be asked for. */
export function useDepartmentFilter() {
  const query = useDepartmentsQuery();
  const [departmentId, setDepartmentId] = useState<number>();
  const departments = query.data ?? NO_DEPARTMENTS;
  const hasMany = departments.length > DEPARTMENTS_SHOWN_TOGETHER;
  const mustChoose = hasMany && departmentId === undefined;
  return {
    query,
    departments,
    departmentId,
    setDepartmentId,
    hasMany,
    mustChoose,
    canRead: query.data !== undefined && !mustChoose,
  };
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
