/**
 * Runtime feature-module server-state hooks (TanStack Query).
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { listEnabledModules, listModules, setModuleEnabled } from '../services/moduleService';
import type { Module } from '../types';

// Module-private: nothing outside this file invalidates a modules query
// directly.
const modulesKey = ['modules'] as const;

/** Every module and its switch. */
export function useModulesQuery() {
  return useQuery({
    queryKey: modulesKey,
    queryFn: async (): Promise<Module[]> => {
      const res = await listModules();
      return res.success && res.data ? res.data : [];
    },
  });
}

/** Which optional modules are on for the signed-in user; none while unknown. */
export function useEnabledModules() {
  const { data, isPending, error, refetch } = useQuery({
    queryKey: [...modulesKey, 'enabled'],
    queryFn: async (): Promise<string[]> => (await listEnabledModules()).data ?? [],
  });
  return {
    isPending,
    /** Why it is unknown, when the first load failed. */
    loadError: data ? null : error,
    refetch,
    /** True for the core, which has no module code. */
    isModuleOn: (code?: string): boolean => !code || Boolean(data?.includes(code)),
  };
}

/** Switches a module; the caller's own modules are read again, so the menu follows. */
export function useSetModuleEnabled() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ code, isEnabled, justification }: { code: string; isEnabled: boolean; justification?: string }) =>
      setModuleEnabled(code, isEnabled, justification),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: modulesKey }),
  });
}
