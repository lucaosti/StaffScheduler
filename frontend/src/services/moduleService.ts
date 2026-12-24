/**
 * Module service — wraps the `/api/modules` endpoints.
 *
 * Routed through the generated client so path, method and body are checked
 * against the OpenAPI contract at compile time. See `departmentService` for
 * the full rationale.
 *
 * WHY THE PATH PARAMETERS ARE NOT COERCED HERE: `code` is a string in
 * the contract, unlike the numeric `id` parameters elsewhere, so it passes
 * through untouched. The client escapes it, which is what the removed
 * `encodeURIComponent` call was doing by hand — a module code containing a
 * slash would otherwise have broken the path.
 *
 * @author Luca Ostinelli
 */

import { ApiResponse, Module } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';

type ModuleToggleBody = paths['/modules/{code}']['put']['requestBody']['content']['application/json'];

export const listModules = (): Promise<ApiResponse<Module[]>> =>
  apiClient.get<Module[], '/modules'>('/modules');

export const listEnabledModules = (): Promise<ApiResponse<string[]>> =>
  apiClient.get<string[], '/modules/enabled'>('/modules/enabled');

export const setModuleEnabled = (
  code: string,
  isEnabled: boolean,
  justification?: string
): Promise<ApiResponse<Module>> =>
  apiClient.put<Module, '/modules/{code}'>(
    '/modules/{code}',
    { isEnabled, justification: justification || null } satisfies ModuleToggleBody,
    { params: { code } }
  );
