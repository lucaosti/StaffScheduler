/**
 * The working-time limits in force for the current user (TanStack Query).
 *
 * Read-only: they come from the contract, the policies and the settings, all
 * set by a manager.
 *
 * @author Luca Ostinelli
 */

import { useQuery } from '@tanstack/react-query';
import { getMyWorkingTimeLimits, type WorkingTimeLimits } from '../services/preferencesService';

export function useMyWorkingTimeLimitsQuery() {
  return useQuery({
    queryKey: ['my-working-time-limits'],
    queryFn: async (): Promise<WorkingTimeLimits> => (await getMyWorkingTimeLimits()).data!,
  });
}
