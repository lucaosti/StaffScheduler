/**
 * Password server-state hooks (TanStack Query).
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery } from '@tanstack/react-query';
import { changePassword, requestPasswordReset, setPasswordWithToken } from '../services/authService';
import { getSystemInfo } from '../services/systemService';

/** Whether this system can email a reset link; undefined until it has answered. */
export function usePasswordResetAvailable(): boolean | undefined {
  return useQuery({
    queryKey: ['system-info'],
    queryFn: async () => (await getSystemInfo()).data ?? null,
  }).data?.passwordResetAvailable;
}

export function useRequestPasswordReset() {
  return useMutation({ mutationFn: requestPasswordReset });
}

export function useChangePassword() {
  return useMutation({ mutationFn: changePassword });
}

export function useSetPassword() {
  return useMutation({ mutationFn: setPasswordWithToken });
}
