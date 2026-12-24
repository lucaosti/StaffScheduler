/**
 * Preferences hooks (TanStack Query): the caller's own, and the limits a
 * manager sets for a person.
 *
 * The Settings → Work tab shows the caller's working-time limits read-only
 * from this query. There is deliberately no self-service save hook: the
 * limits are set by a manager (`preferences.manage`), and the fields the tab
 * once "saved" had nowhere to be stored (#843). Failure is tolerated: the
 * query yields null and the tab says no limits are on record.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getMyPreferences,
  getPersonLimits,
  savePersonLimits,
  type SavePersonLimitsBody,
  type UserPreferences,
} from '../services/preferencesService';

// Module-private: nothing outside this file invalidates a preferences
// query directly.
const myPreferencesKey = ['my-preferences'] as const;

/** The current user's saved preferences (null when none/failed). */
export function useMyPreferencesQuery() {
  return useQuery({
    queryKey: myPreferencesKey,
    queryFn: async (): Promise<UserPreferences | null> => {
      const res = await getMyPreferences();
      return res?.success && res?.data ? (res.data as UserPreferences) : null;
    },
  });
}

const personLimitsKey = (userId: number) => ['person-limits', userId] as const;

/** What is stored for a person, and the limits that apply to them today. */
export function usePersonLimitsQuery(userId: number) {
  return useQuery({
    queryKey: personLimitsKey(userId),
    queryFn: async () => (await getPersonLimits(userId)).data!,
    // A contract or a policy changed on another page changes the answer.
    staleTime: 0,
  });
}

export function useSavePersonLimits(userId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: SavePersonLimitsBody) => savePersonLimits(userId, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: personLimitsKey(userId) }),
  });
}
