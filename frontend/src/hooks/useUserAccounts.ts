/**
 * User account server-state hooks (TanStack Query).
 *
 * Deactivation is a soft delete, so the list changes shape rather than losing
 * a row — which is why every mutation invalidates the key instead of removing
 * an entry from the cache.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  createUserAccount,
  deactivateUserAccount,
  erasePersonalData,
  getUserAccount,
  getUserAccounts,
  sendPasswordLink,
  UserAccount,
  UserFilters,
  updateUserAccount,
} from '../services/userAccountService';

const accountKeys = {
  all: ['user-accounts'] as const,
  list: (filters: UserFilters) => ['user-accounts', filters] as const,
};

export function useUserAccountsQuery(filters: UserFilters = {}, enabled = true) {
  return useQuery({
    queryKey: accountKeys.list(filters),
    queryFn: async (): Promise<UserAccount[]> => (await getUserAccounts(filters)).data ?? [],
    enabled,
  });
}

/** What ending an account does to the shifts and on-call periods ahead of its person, for the confirmation. */
export function useFreedDutiesText(id: number | undefined): string {
  const { t } = useTranslation();
  const { data: account } = useQuery({
    queryKey: [...accountKeys.all, id, 'duties-ahead'],
    queryFn: async () => (await getUserAccount(id!)).data!,
    enabled: id !== undefined,
    staleTime: 0,
  });
  return account === undefined
    ? t('admin.userAccounts.freedDutiesUnknown')
    : t('admin.userAccounts.freedDuties', { shifts: account.futureShifts, onCall: account.futureOnCallPeriods });
}

export function useUserAccountMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: accountKeys.all });
  // The freed shifts show on the schedule, the shifts, the dashboard and more.
  const invalidateEverything = () => queryClient.invalidateQueries();

  return {
    create: useMutation({
      mutationFn: (body: Parameters<typeof createUserAccount>[0]) => createUserAccount(body),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: { id: number } & Parameters<typeof updateUserAccount>[1]) =>
        updateUserAccount(id, body),
      onSuccess: invalidate,
    }),
    sendLink: useMutation({ mutationFn: sendPasswordLink }),
    deactivate: useMutation({
      mutationFn: (id: number) => deactivateUserAccount(id),
      onSuccess: invalidateEverything,
    }),
    erase: useMutation({
      mutationFn: ({ id, name }: { id: number; name: string }) => erasePersonalData(id, name),
      onSuccess: invalidateEverything,
    }),
  };
}
