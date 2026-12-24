/**
 * Server-state hooks for employees and departments (TanStack Query).
 *
 * WHY THESE LIVE IN A HOOK, NOT IN THE PAGE
 * -----------------------------------------
 * The Employees page previously owned all of this: a loading flag, an error
 * string, a mount effect, a debounce-timer ref, and manual `reload()` calls
 * after every create/update/delete. Extracting it into query/mutation hooks
 * gives one cache keyed by the search+department filter, request deduplication,
 * background refetch, and — the part hand-rolled code kept getting subtly wrong
 * — a single invalidation point: every mutation invalidates the employees key,
 * so the list (and any other observer of the same key) refreshes exactly once,
 * from one place. Other pages that need the same data import the same hooks and
 * share the same cache entry rather than re-fetching.
 *
 * The service layer returns the ApiResponse envelope ({ success, data, error }).
 * The query functions unwrap it and THROW on failure, because TanStack Query's
 * error state is driven by thrown errors — this is what turns a failed request
 * into `isError`/`error` for the UI instead of a silently empty list.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import * as employeeService from '../services/employeeService';
import type { CreateEmployeeData, EmployeeFilters, UpdateEmployeeData } from '../services/employeeService';
import type { ApiResponse, Employee, InitialCredential, Invited } from '../types';
import { getDepartments } from '../services/departmentService';

/**
 * Query-key factory. Centralising the keys means a mutation can invalidate
 * `employeeKeys.all` and hit every list variant (all filters and pages)
 * without any page needing to know which filters are currently cached.
 */
const employeeKeys = {
  all: ['employees'] as const,
  list: (filters: EmployeeFilters) => ['employees', 'list', filters] as const,
};

const departmentKeys = {
  all: ['departments'] as const,
};

const fetchEmployees = async (filters: EmployeeFilters) => {
  const res = await employeeService.getEmployees(filters);
  if (!res.success || !res.data) {
    throw new Error(res.error?.message ?? 'Failed to load employees.');
  }
  return { employees: res.data, total: res.meta?.total ?? res.data.length };
};

/** One page of employees, filtered by the server, with the total that match. */
export function useEmployeesPage(filters: EmployeeFilters) {
  return useQuery({
    queryKey: employeeKeys.list(filters),
    queryFn: () => fetchEmployees(filters),
    // Keep the previous page of results visible while a new filter fetches, so
    // typing in the search box updates smoothly instead of flashing a spinner —
    // this preserves the old "don't show the full-page loader on filter change"
    // behaviour without a manual showLoading flag.
    placeholderData: keepPreviousData,
  });
}

/**
 * Everyone the caller may see, or the members of one department. For pickers
 * and member lists, which the paged list above would cut off. shortcut: the
 * server refuses more than 5000 people, make the pickers search on the server
 * when an organization outgrows that.
 *
 * @param enabled false when the caller has no use for the list yet — an
 * employee picker that is not on screen is a request for an answer nobody
 * reads.
 */
export function usePeopleQuery({ departmentId, enabled = true }: { departmentId?: number; enabled?: boolean } = {}) {
  return useQuery({
    enabled,
    queryKey: [...employeeKeys.all, 'people', departmentId ?? null],
    queryFn: async () => (await fetchEmployees({ department: departmentId?.toString() })).employees,
  });
}

/** Departments for the employee form's dropdown. Non-critical: failure is tolerated by callers. */
export function useDepartmentsQuery() {
  return useQuery({
    queryKey: departmentKeys.all,
    queryFn: async () => {
      const res = await getDepartments();
      if (!res.success || !res.data) {
        throw new Error(res.error?.message ?? 'Failed to load departments.');
      }
      return res.data;
    },
  });
}

/** Delete an employee, then refresh everything: the freed shifts show on many pages. */
export function useDeleteEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number | string) => employeeService.deleteEmployee(id),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

/** Create everyone in a CSV file, then refresh every employees list. */
export function useImportEmployees() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ csv, orgUnitId, credential }: { csv: string; orgUnitId: number; credential: InitialCredential }) =>
      employeeService.importEmployees(csv, orgUnitId, credential),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: employeeKeys.all }),
  });
}

/**
 * Create or update an employee (one hook, since the form is shared). Passing an
 * `id` updates; omitting it creates. Invalidates the employees list on success.
 */
export function useSaveEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      data,
    }: {
      id?: number | string;
      data: CreateEmployeeData | UpdateEmployeeData;
    }): Promise<ApiResponse<Employee & Invited>> =>
      id !== undefined
        ? employeeService.updateEmployee(id, data as UpdateEmployeeData)
        : employeeService.createEmployee(data as CreateEmployeeData),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: employeeKeys.all }),
  });
}
