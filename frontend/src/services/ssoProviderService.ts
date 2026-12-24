/**
 * Single sign-on providers: their administration (`/sso/providers`) and the
 * public list the login page offers (`/auth/sso/providers`).
 *
 * @author Luca Ostinelli
 */

import type { ApiResponse } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';
import { API_BASE_URL } from './apiUtils';

export interface SsoProvider {
  id: number;
  name: string;
  issuer: string;
  clientId: string;
  /** False when the server holds no client secret that it can read. */
  hasClientSecret: boolean;
  authorizationUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  isActive: boolean;
  jitProvisioningEnabled: boolean;
  trustsEmails: boolean;
  defaultRoleId: number | null;
  callbackUrl: string;
}

export type SsoSignInOption = Pick<SsoProvider, 'id' | 'name'>;

export type CreateSsoProviderInput = NonNullable<
  paths['/sso/providers']['post']['requestBody']
>['content']['application/json'];
export type UpdateSsoProviderInput = NonNullable<
  paths['/sso/providers/{id}']['put']['requestBody']
>['content']['application/json'];

export const listSsoProviders = (): Promise<ApiResponse<SsoProvider[]>> =>
  apiClient.get<SsoProvider[], '/sso/providers'>('/sso/providers');

export const createSsoProvider = (body: CreateSsoProviderInput): Promise<ApiResponse<SsoProvider>> =>
  apiClient.post<SsoProvider, '/sso/providers'>('/sso/providers', body);

export const updateSsoProvider = (id: number, body: UpdateSsoProviderInput): Promise<ApiResponse<SsoProvider>> =>
  apiClient.put<SsoProvider, '/sso/providers/{id}'>('/sso/providers/{id}', body, { params: { id } });

export const deleteSsoProvider = (id: number): Promise<ApiResponse<void>> =>
  apiClient.delete<void, '/sso/providers/{id}'>('/sso/providers/{id}', { params: { id } });

export const listSsoSignInOptions = (): Promise<ApiResponse<SsoSignInOption[]>> =>
  apiClient.get<SsoSignInOption[], '/auth/sso/providers'>('/auth/sso/providers');

/** The address the browser navigates to, not a request: it redirects to the provider. */
export const ssoLoginUrl = (id: number): string => `${API_BASE_URL}/auth/sso/${id}/login`;
