/**
 * Organisation server-state hooks (TanStack Query).
 *
 * Shared by the OrgChart (read-only tree view) and OrgManagement pages. The org
 * tree and the current user's manager chain are cached queries; a unit's member
 * list is a query gated on a unit being selected (`enabled`), so clicking a node
 * fetches its members on demand and re-selecting a previously-viewed node is
 * served from cache instead of re-fetching.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  getTree,
  getManagerChain,
  getAuthorityProfile,
  listMembersDetailed,
  listUnits,
  listMembers,
  listLoans,
  listHolidays,
  addHoliday,
  removeHoliday,
  createUnit,
  updateUnit,
  deleteUnit,
  type AddHolidayInput,
  type CreateUnitInput,
  type OrgUnit,
  type OrgUnitNode,
  type ManagerChainLink,
  type AuthorityProfile,
  type OrgUnitMemberDetail,
  type UserOrgUnit,
  type EmployeeLoan,
  type PublicHoliday,
} from '../services/orgService';
import { timeOffKeys } from './useTimeOff';

export const orgKeys = {
  all: ['org'] as const,
  tree: ['org', 'tree'] as const,
  managerChain: ['org', 'manager-chain'] as const,
  members: (unitId: number | null) => ['org', 'members', unitId] as const,
  units: ['org', 'units'] as const,
  unitMembers: (unitId: number | null) => ['org', 'unit-members', unitId] as const,
  loans: ['org', 'loans'] as const,
  holidays: (unitId: number | null) => ['org', 'holidays', unitId] as const,
  // Keyed by subject, so viewing a colleague's profile does not evict your own.
  authority: (userId: number | null) => ['org', 'authority', userId] as const,
};

/** The full org-unit tree (roots with nested children). */
export function useOrgTreeQuery() {
  return useQuery({
    queryKey: orgKeys.tree,
    queryFn: async (): Promise<OrgUnitNode[]> => {
      const res = await getTree();
      return res.data ?? [];
    },
  });
}

/** The current user's upward manager chain; tolerant of failure (empty on error). */
export function useManagerChainQuery() {
  return useQuery({
    queryKey: orgKeys.managerChain,
    queryFn: async (): Promise<ManagerChainLink[]> => {
      const res = await getManagerChain();
      return res.data ?? [];
    },
  });
}

/** Detailed members of a unit; only fetched once a unit is selected. */
export function useUnitMembersQuery(unitId: number | null) {
  return useQuery({
    queryKey: orgKeys.members(unitId),
    queryFn: async (): Promise<OrgUnitMemberDetail[]> => {
      const res = await listMembersDetailed(unitId as number);
      return res.data ?? [];
    },
    enabled: unitId !== null,
  });
}

interface OrgUnitsData {
  units: OrgUnit[];
  tree: OrgUnitNode[];
}

/** Flat unit list + nested tree, loaded together (both derive from the same edit). */
export function useOrgUnitsQuery() {
  return useQuery({
    queryKey: orgKeys.units,
    queryFn: async (): Promise<OrgUnitsData> => {
      const [list, t] = await Promise.all([listUnits(), getTree()]);
      return { units: list.data ?? [], tree: t.data ?? [] };
    },
  });
}

/**
 * Create a unit, or update the one given. Like a deletion, it refreshes every
 * org query: the tree, the unit list, manager chains and authority profiles
 * are all views of the same hierarchy.
 */
export function useSaveUnit(id?: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (unit: CreateUnitInput) => (id === undefined ? createUnit(unit) : updateUnit(id, unit)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKeys.all }),
  });
}

export function useDeleteUnit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => deleteUnit(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKeys.all }),
  });
}

/** A unit's membership rows (OrgManagement's member tab); gated on a selection. */
export function useOrgUnitMembersQuery(unitId: number | null) {
  return useQuery({
    queryKey: orgKeys.unitMembers(unitId),
    queryFn: async (): Promise<UserOrgUnit[]> => {
      const res = await listMembers(unitId as number);
      return res.data ?? [];
    },
    enabled: unitId !== null,
  });
}

const holidaysOptions = (unitId: number | null) => ({
  queryKey: orgKeys.holidays(unitId),
  queryFn: async () => (await listHolidays(unitId as number)).data ?? [],
  enabled: unitId !== null,
});

export function useHolidaysQuery(unitId: number | null) {
  return useQuery(holidaysOptions(unitId));
}

// Module scope so the reference is stable, and the result is only built again when a list changes.
const combineHolidays = (results: UseQueryResult<PublicHoliday[]>[]) => {
  const byDay = new Map<string, Set<string>>();
  for (const { date, name } of results.flatMap((r) => r.data ?? [])) {
    byDay.set(date, (byDay.get(date) ?? new Set()).add(name));
  }
  return { byDay, error: results.find((r) => r.error)?.error };
};

/** The names of the holidays of several units, by calendar day. */
export function useHolidaysByDay(unitIds: number[]) {
  return useQueries({ queries: Array.from(new Set(unitIds)).map(holidaysOptions), combine: combineHolidays });
}

/** Adds and removes holidays; the units below have them too, and the leave they save changes. */
export function useHolidayMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () =>
    Promise.all(
      [['org', 'holidays'], timeOffKeys.all].map((queryKey) => queryClient.invalidateQueries({ queryKey }))
    );
  return {
    add: useMutation({
      mutationFn: ({ unitId, ...body }: { unitId: number } & AddHolidayInput) => addHoliday(unitId, body),
      onSuccess,
    }),
    remove: useMutation({ mutationFn: (id: number) => removeHoliday(id), onSuccess }),
  };
}

/** All employee loans (the loans inbox). */
export function useOrgLoansQuery(enabled: boolean) {
  return useQuery({
    queryKey: orgKeys.loans,
    enabled,
    queryFn: async (): Promise<EmployeeLoan[]> => {
      const res = await listLoans();
      return res.data ?? [];
    },
  });
}

/**
 * The authority profile for a person, or for the caller when `userId` is null.
 *
 * Not gated with `enabled`: null is a meaningful argument here (it means "mine")
 * rather than "not ready yet", which is the case `enabled` exists for.
 */
export function useAuthorityQuery(userId: number | null) {
  return useQuery<AuthorityProfile>({
    queryKey: orgKeys.authority(userId),
    queryFn: async () => {
      const res = await getAuthorityProfile(userId ?? undefined);
      return res.data as AuthorityProfile;
    },
  });
}
