/**
 * Single sign-on providers as server state.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createSsoProvider,
  deleteSsoProvider,
  listSsoProviders,
  listSsoSignInOptions,
  updateSsoProvider,
  type CreateSsoProviderInput,
  type UpdateSsoProviderInput,
} from '../services/ssoProviderService';
import { isNativePlatform } from '../services/mobileAuthStorage';

const ssoProviderKeys = {
  all: ['sso-providers'] as const,
  signIn: ['sso-providers', 'sign-in'] as const,
};

export function useSsoProvidersQuery() {
  return useQuery({
    queryKey: ssoProviderKeys.all,
    queryFn: async () => (await listSsoProviders()).data ?? [],
  });
}

/**
 * The providers the login page offers. None in the mobile app, whose session is
 * not in the browser's cookies, and none with the module off (a 404, not retried).
 */
export function useSsoSignInOptions() {
  return useQuery({
    queryKey: ssoProviderKeys.signIn,
    queryFn: async () => (await listSsoSignInOptions()).data ?? [],
    enabled: !isNativePlatform(),
    retry: false,
  }).data ?? [];
}

/** Creates a provider, or updates the one given. */
export function useSaveSsoProvider(id?: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (provider: UpdateSsoProviderInput) =>
      // A new provider's form starts with every field empty, so validation has asked for each.
      id === undefined ? createSsoProvider(provider as CreateSsoProviderInput) : updateSsoProvider(id, provider),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ssoProviderKeys.all }),
  });
}

export function useDeleteSsoProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => deleteSsoProvider(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ssoProviderKeys.all }),
  });
}
