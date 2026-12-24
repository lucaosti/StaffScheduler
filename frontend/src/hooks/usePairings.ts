/**
 * Server-state hooks for the pairing rules (TanStack Query).
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createPairing, deletePairing, getPairings, updatePairingReason } from '../services/pairingService';

const pairingsKey = ['pairings'] as const;

export function usePairingsQuery() {
  return useQuery({
    queryKey: pairingsKey,
    queryFn: async () => (await getPairings()).data ?? [],
  });
}

export function usePairingMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () => queryClient.invalidateQueries({ queryKey: pairingsKey });

  return {
    create: useMutation({ mutationFn: createPairing, onSuccess }),
    updateReason: useMutation({
      mutationFn: ({ id, reason }: { id: number; reason: string | null }) => updatePairingReason(id, reason),
      onSuccess,
    }),
    remove: useMutation({ mutationFn: deletePairing, onSuccess }),
  };
}
