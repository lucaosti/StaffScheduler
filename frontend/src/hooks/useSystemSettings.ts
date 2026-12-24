/**
 * The organization's currency (TanStack Query), and the formatter that applies
 * it. Components format amounts through `useFormatCurrency`, so a change of the
 * setting reaches every amount on screen.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getCurrency, updateCurrency } from '../services/settingsService';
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
