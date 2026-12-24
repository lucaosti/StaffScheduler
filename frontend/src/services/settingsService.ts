/**
 * System settings service: the organization's currency, and how long records are
 * kept.
 *
 * Everyone reads the currency, because every amount in the app is shown in it;
 * everything else requires `settings.manage`.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse } from '../types';
import { apiClient } from '../api/client';

export const getCurrency = (): Promise<ApiResponse<{ currency: string }>> =>
  apiClient.get<{ currency: string }, '/settings/currency'>('/settings/currency');

export const updateCurrency = (currency: string): Promise<ApiResponse<{ currency: string }>> =>
  apiClient.put<{ currency: string }, '/settings/currency'>('/settings/currency', { currency });

/** Months each type of record is kept, by setting key, as stored: text. */
export const getRetention = (): Promise<ApiResponse<Array<{ key: string; value: string }>>> =>
  apiClient.get<Array<{ key: string; value: string }>, '/settings/category/{category}'>(
    '/settings/category/{category}',
    { params: { category: 'privacy' } }
  );

export const updateRetention = (key: string, value: string): Promise<ApiResponse<void>> =>
  apiClient.put<void, '/settings/{category}/{key}'>(
    '/settings/{category}/{key}',
    { value },
    { params: { category: 'privacy', key } }
  );
