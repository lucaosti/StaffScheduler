/**
 * Outbound webhooks — wraps `/api/webhooks`.
 *
 * @author Luca Ostinelli
 */

import type { WebhookSubscription } from '@staff-scheduler/shared';
import type { ApiResponse } from '../types';
import type { paths } from '../api/schema';
import { apiClient } from '../api/client';

export type { WebhookSubscription };

export interface WebhookDelivery {
  id: number;
  eventType: WebhookSubscription['eventTypes'][number];
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  /** What the endpoint answered, or null when it did not answer. */
  responseStatus: number | null;
  lastError: string | null;
  createdAt: string;
}

type CreateWebhookInput = NonNullable<
  paths['/webhooks']['post']['requestBody']
>['content']['application/json'];
export type UpdateWebhookInput = NonNullable<
  paths['/webhooks/{id}']['put']['requestBody']
>['content']['application/json'];

export const listWebhooks = (): Promise<ApiResponse<WebhookSubscription[]>> =>
  apiClient.get<WebhookSubscription[], '/webhooks'>('/webhooks');

/** The only answer that ever carries the signing secret. */
export const createWebhook = (
  body: CreateWebhookInput
): Promise<ApiResponse<WebhookSubscription & { secret: string }>> =>
  apiClient.post<WebhookSubscription & { secret: string }, '/webhooks'>('/webhooks', body);

export const updateWebhook = (id: number, body: UpdateWebhookInput): Promise<ApiResponse<WebhookSubscription>> =>
  apiClient.put<WebhookSubscription, '/webhooks/{id}'>('/webhooks/{id}', body, { params: { id } });

export const deleteWebhook = (id: number): Promise<ApiResponse<void>> =>
  apiClient.delete<void, '/webhooks/{id}'>('/webhooks/{id}', { params: { id } });

export const listWebhookDeliveries = (id: number): Promise<ApiResponse<WebhookDelivery[]>> =>
  apiClient.get<WebhookDelivery[], '/webhooks/{id}/deliveries'>('/webhooks/{id}/deliveries', { params: { id } });
