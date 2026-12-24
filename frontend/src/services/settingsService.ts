/**
 * System settings service: the organization's currency.
 *
 * Everyone reads it, because every amount in the app is shown in it; changing
 * it requires `settings.manage`.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse } from '../types';
import { apiClient } from '../api/client';

export const getCurrency = (): Promise<ApiResponse<{ currency: string }>> =>
  apiClient.get<{ currency: string }, '/settings/currency'>('/settings/currency');

export const updateCurrency = (currency: string): Promise<ApiResponse<{ currency: string }>> =>
  apiClient.put<{ currency: string }, '/settings/currency'>('/settings/currency', { currency });
