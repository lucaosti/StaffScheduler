/**
 * Outbound webhooks as server state.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  updateWebhook,
  type UpdateWebhookInput,
} from '../services/webhookService';

const webhookKeys = {
  all: ['webhooks'] as const,
  deliveries: (id: number) => ['webhooks', id, 'deliveries'] as const,
};

export function useWebhooksQuery() {
  return useQuery({
    queryKey: webhookKeys.all,
    queryFn: async () => (await listWebhooks()).data ?? [],
  });
}

export function useWebhookDeliveriesQuery(id: number) {
  return useQuery({
    queryKey: webhookKeys.deliveries(id),
    queryFn: async () => (await listWebhookDeliveries(id)).data ?? [],
  });
}

export function useWebhookMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () => queryClient.invalidateQueries({ queryKey: webhookKeys.all });

  return {
    create: useMutation({ mutationFn: createWebhook, onSuccess }),
    update: useMutation({
      mutationFn: ({ id, ...body }: { id: number } & UpdateWebhookInput) => updateWebhook(id, body),
      onSuccess,
    }),
    remove: useMutation({ mutationFn: deleteWebhook, onSuccess }),
  };
}
