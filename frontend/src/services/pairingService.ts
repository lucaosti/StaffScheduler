/**
 * Pairing rules service — wraps `/api/employee-pairings`.
 *
 * @author Luca Ostinelli
 */

import type { ApiResponse } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';

export type CreatePairingBody = NonNullable<
  paths['/employee-pairings']['post']['requestBody']
>['content']['application/json'];

export interface Pairing {
  id: number;
  userId: number;
  userName: string;
  otherUserId: number;
  otherUserName: string;
  kind: CreatePairingBody['kind'];
  reason: string | null;
}

export const getPairings = (): Promise<ApiResponse<Pairing[]>> =>
  apiClient.get<Pairing[], '/employee-pairings'>('/employee-pairings');

export const createPairing = (body: CreatePairingBody): Promise<ApiResponse<Pairing>> =>
  apiClient.post<Pairing, '/employee-pairings'>('/employee-pairings', body);

export const updatePairingReason = (id: number, reason: string | null): Promise<ApiResponse<Pairing>> =>
  apiClient.put<Pairing, '/employee-pairings/{id}'>('/employee-pairings/{id}', { reason }, { params: { id } });

export const deletePairing = (id: number): Promise<ApiResponse<void>> =>
  apiClient.delete<void, '/employee-pairings/{id}'>('/employee-pairings/{id}', { params: { id } });
