/**
 * Policies page server-state hook (TanStack Query).
 *
 * The Policies page loads three things as one screen — policies, exception
 * requests and compliance presets — and every mutation re-ran a single
 * `refresh()`. One composite query preserves that single load unit while
 * adding caching; the page redefines `refresh()` as an invalidation of this
 * key, so a mutation refreshes all three at once as before.
 *
 * @author Luca Ostinelli
 */

import { useQuery } from '@tanstack/react-query';
import {
  listPolicies,
  listExceptions,
  listPresets,
  type Policy,
  type PolicyExceptionRequest,
  type CompliancePreset,
} from '../services/policyService';

interface PoliciesPageData {
  policies: Policy[];
  exceptions: PolicyExceptionRequest[];
  presets: CompliancePreset[];
}

export const policiesKey = ['policies-page'] as const;

/** All Policies-page data as one cached unit. */
export function usePoliciesPageData() {
  return useQuery({
    queryKey: policiesKey,
    queryFn: async (): Promise<PoliciesPageData> => {
      const [p, e, pr] = await Promise.all([listPolicies(), listExceptions({}), listPresets()]);
      return {
        policies: p.data ?? [],
        exceptions: e.data ?? [],
        presets: pr.data ?? [],
      };
    },
  });
}
