/**
 * Governance / responsibility server-state hooks (TanStack Query).
 *
 * The matrix query is shared by the RaciMatrix page (read-only matrix view)
 * and the Governance page, so both read the same cache entry instead of each
 * fetching independently. The rule mutations back the Governance page;
 * each invalidates the query family its own writes affect rather than the
 * caller managing `queryClient` by hand.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createResponsibilityRule,
  deleteResponsibilityRule,
  getResponsibilityMatrix,
  getRuleOptions,
  listResponsibilityRules,
  updateResponsibilityRule,
  type CreateResponsibilityRuleInput,
  type MatrixEntry,
  type ResponsibilityRule,
  type ResponsibilitySubjectType,
  type UpdateResponsibilityRuleInput,
} from '../services/responsibilityService';
import { useOrgUnitsQuery } from './useOrg';

export const SUBJECT_TYPE_LABEL_KEYS: Record<ResponsibilitySubjectType, string> = {
  org_unit: 'governance.subjectTypes.orgUnit',
  department: 'governance.subjectTypes.department',
  role: 'governance.subjectTypes.role',
  all: 'governance.subjectTypes.all',
};

export const governanceKeys = {
  matrix: ['responsibility-matrix'] as const,
  rules: ['responsibility-rules'] as const,
  options: ['responsibility-rule-options'] as const,
};

/** The full responsibility (RACI) matrix. */
export function useResponsibilityMatrixQuery() {
  return useQuery({
    queryKey: governanceKeys.matrix,
    queryFn: async (): Promise<MatrixEntry[]> => {
      const res = await getResponsibilityMatrix();
      return res.data?.matrix ?? [];
    },
  });
}

/** The responsibility rules, active or not; only fetched when `enabled`. */
export function useResponsibilityRulesQuery(enabled: boolean) {
  return useQuery({
    queryKey: governanceKeys.rules,
    queryFn: async (): Promise<ResponsibilityRule[]> => {
      const res = await listResponsibilityRules();
      return res.success ? (res.data as ResponsibilityRule[]) : [];
    },
    enabled,
  });
}

/** The permission codes, departments and roles a rule can name. */
export function useRuleOptionsQuery() {
  return useQuery({
    queryKey: governanceKeys.options,
    queryFn: async () => (await getRuleOptions()).data,
  });
}

/** The subjects a rule can name, by type, and the name of each one. */
export function useRuleSubjects() {
  const { departments = [], roles = [] } = useRuleOptionsQuery().data ?? {};
  const units = useOrgUnitsQuery().data?.units ?? [];
  const subjects: Record<ResponsibilitySubjectType, Array<{ id: number; name: string }>> = {
    org_unit: units,
    department: departments,
    role: roles,
    all: [],
  };
  // One that was deleted, or that the caller cannot see, has no name here.
  const nameOf = (type: ResponsibilitySubjectType, id: number): string =>
    subjects[type].find((subject) => subject.id === id)?.name ?? `#${id}`;
  return { subjects, nameOf };
}

/** Create / toggle-active / delete a responsibility rule. Each refreshes the list and the matrix. */
export function useResponsibilityRuleMutations() {
  const queryClient = useQueryClient();
  const invalidate = () =>
    Promise.all([governanceKeys.rules, governanceKeys.matrix].map((queryKey) => queryClient.invalidateQueries({ queryKey })));

  return {
    create: useMutation({
      mutationFn: (input: CreateResponsibilityRuleInput) => createResponsibilityRule(input),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ...patch }: { id: number } & UpdateResponsibilityRuleInput) =>
        updateResponsibilityRule(id, patch),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: number) => deleteResponsibilityRule(id),
      onSuccess: invalidate,
    }),
  };
}
