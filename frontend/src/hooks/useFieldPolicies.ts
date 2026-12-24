/**
 * Employee field policies as server state.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  deleteFieldPolicy,
  listFieldPolicies,
  saveFieldPolicy,
  type FieldPolicy,
  type FieldPolicySet,
} from '../services/fieldPolicyService';

// Module-private: nothing outside this file invalidates a field-policy query
// directly (unlike rbacKeys, which a related page reaches for after a role
// mutation). Exporting it now would be a public surface with no caller.
const fieldPoliciesKey = ['field-policies'] as const;

export function useFieldPoliciesQuery() {
  return useQuery({
    queryKey: fieldPoliciesKey,
    queryFn: async (): Promise<FieldPolicySet> => {
      const res = await listFieldPolicies();
      return (res.data as FieldPolicySet) ?? { policies: [], governableCoreFields: [], permissionCodes: [] };
    },
  });
}

export function useSaveFieldPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: FieldPolicy) => saveFieldPolicy(input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: fieldPoliciesKey });
    },
  });
}

export function useDeleteFieldPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (fieldKey: string) => deleteFieldPolicy(fieldKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: fieldPoliciesKey });
    },
  });
}
