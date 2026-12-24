/**
 * Employment contract server-state hooks (TanStack Query).
 *
 * A person's contract history is keyed per user and gated with `enabled`: it
 * is only meaningful once someone has been chosen, and it is the answer to
 * "which limits applied when", not a list anyone browses.
 *
 * Assigning invalidates everything, not just that person's history: the
 * catalogue rows carry no per-person state, but the same manager is usually
 * assigning several people in a row and a stale history is the one thing that
 * makes the overlap refusal look wrong.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  assignContract,
  AssignContractInput,
  ContractAssignment,
  correctUserContract,
  createContract,
  EmploymentContract,
  getContracts,
  getLeaveEntitlements,
  getUserContracts,
  LeaveEntitlement,
  setLeaveEntitlement,
  removeUserContract,
  updateContract,
} from '../services/employmentContractService';
import { timeOffKeys } from './useTimeOff';

const contractKeys = {
  all: ['employment-contracts'] as const,
  catalogue: ['employment-contracts', 'catalogue'] as const,
  forUser: (userId: number) => ['employment-contracts', 'user', userId] as const,
  leave: (userId: number) => ['employment-contracts', 'leave', userId] as const,
};

export function useContractsQuery() {
  return useQuery({
    queryKey: contractKeys.catalogue,
    queryFn: async (): Promise<EmploymentContract[]> => (await getContracts()).data ?? [],
  });
}

export function useUserContractsQuery(userId: number | null) {
  return useQuery({
    queryKey: contractKeys.forUser(userId ?? 0),
    queryFn: async (): Promise<ContractAssignment[]> =>
      (await getUserContracts(userId as number)).data ?? [],
    enabled: userId !== null,
  });
}

export function useLeaveEntitlementsQuery(userId: number) {
  return useQuery({
    queryKey: contractKeys.leave(userId),
    queryFn: async () => (await getLeaveEntitlements(userId)).data ?? [],
  });
}

export function useSetLeaveEntitlement(userId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: LeaveEntitlement) => setLeaveEntitlement(userId, body),
    onSuccess: () =>
      Promise.all(
        [contractKeys.leave(userId), timeOffKeys.all].map((queryKey) => queryClient.invalidateQueries({ queryKey }))
      ),
  });
}

export function useContractMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: contractKeys.all });

  return {
    create: useMutation({
      mutationFn: (body: Parameters<typeof createContract>[0]) => createContract(body),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: { id: number } & Parameters<typeof updateContract>[1]) =>
        updateContract(id, body),
      onSuccess: invalidate,
    }),
    assign: useMutation({
      mutationFn: ({ userId, ...body }: { userId: number } & AssignContractInput) => assignContract(userId, body),
      onSuccess: invalidate,
    }),
    correct: useMutation({
      mutationFn: ({ userId, id, ...body }: { userId: number; id: number } & AssignContractInput) =>
        correctUserContract(userId, id, body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: ({ userId, id }: { userId: number; id: number }) => removeUserContract(userId, id),
      onSuccess: invalidate,
    }),
  };
}
