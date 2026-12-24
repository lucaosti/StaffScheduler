/**
 * The organization's currency and retention periods (TanStack Query), and the
 * formatter that applies the currency. Components format amounts through
 * `useFormatCurrency`, so a change of the setting reaches every amount on screen.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getCurrency, getRetention, updateCurrency, updateRetention } from '../services/settingsService';
import { formatCurrency } from '../utils/format';

const currencyKey = ['system-settings', 'currency'] as const;

export function useCurrencyQuery() {
  return useQuery({
    queryKey: currencyKey,
    queryFn: async (): Promise<string> => (await getCurrency()).data!.currency,
  });
}

export function useSaveCurrency() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateCurrency,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: currencyKey }),
  });
}

/** Formats an amount in the organization's currency; without a symbol until it is known. */
export function useFormatCurrency(): (amount: number) => string {
  const { data: currency } = useCurrencyQuery();
  return (amount) => formatCurrency(amount, currency);
}

const retentionKey = ['system-settings', 'retention'] as const;

/** The retention periods, by setting key. */
export function useRetentionQuery() {
  return useQuery({
    queryKey: retentionKey,
    queryFn: async (): Promise<Record<string, string>> =>
      Object.fromEntries((await getRetention()).data!.map(({ key, value }) => [key, value])),
  });
}

export function useSaveRetention() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (periods: Record<string, string>) =>
      Promise.all(Object.entries(periods).map(([key, value]) => updateRetention(key, value))),
    onSettled: () => queryClient.invalidateQueries({ queryKey: retentionKey }),
  });
}
