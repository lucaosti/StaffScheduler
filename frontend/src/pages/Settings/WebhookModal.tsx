/**
 * WebhookModal — add a webhook, or edit the one given.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { createWebhookSubscriptionBody, webhookEventType } from '@staff-scheduler/shared';
import FormModal from '../../components/FormModal';
import { useWebhookMutations } from '../../hooks/useWebhooks';
import type { WebhookSubscription } from '../../services/webhookService';

const webhookForm = createWebhookSubscriptionBody.extend({ isActive: z.boolean() });

interface Props {
  webhook?: WebhookSubscription;
  /** Called with the signing secret, which the server never shows again. */
  onCreated: (secret: string) => void;
  onClose: () => void;
}

const WebhookModal: React.FC<Props> = ({ webhook, onCreated, onClose }) => {
  const { t } = useTranslation();
  const { create, update } = useWebhookMutations();
  const save = webhook ? update : create;
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<z.infer<typeof webhookForm>>({
    resolver: zodResolver(webhookForm),
    defaultValues: webhook ?? { url: '', eventTypes: [], isActive: true },
  });

  const submit = ({ url, eventTypes, isActive }: z.infer<typeof webhookForm>) => {
    if (webhook) {
      update.mutate({ id: webhook.id, url, eventTypes, isActive }, { onSuccess: onClose });
      return;
    }
    create.mutate(
      { url, eventTypes },
      {
        onSuccess: ({ data }) => {
          if (data) onCreated(data.secret);
          onClose();
        },
      }
    );
  };

  return (
    <FormModal
      title={webhook ? t('webhooks.editTitle') : t('webhooks.addTitle')}
      error={save.error}
      isSaving={save.isPending}
      onSubmit={handleSubmit(submit)}
      onClose={onClose}
    >
      <div className="mb-3">
        <label htmlFor="webhook-url" className="form-label">{t('webhooks.url')}</label>
        <input
          id="webhook-url"
          type="url"
          className={`form-control${errors.url ? ' is-invalid' : ''}`}
          {...register('url')}
        />
        {errors.url && <div className="invalid-feedback">{errors.url.message}</div>}
      </div>

      <fieldset className="mb-3">
        <legend className="form-label fs-6">{t('webhooks.events')}</legend>
        {webhookEventType.options.map((event) => (
          <div className="form-check" key={event}>
            <input
              id={`webhook-${event}`}
              type="checkbox"
              className="form-check-input"
              value={event}
              {...register('eventTypes')}
            />
            <label className="form-check-label" htmlFor={`webhook-${event}`}>{t(`webhooks.event.${event}`)}</label>
          </div>
        ))}
        {errors.eventTypes && <div className="text-danger small">{t('webhooks.eventsRequired')}</div>}
      </fieldset>

      {webhook && (
        <div className="form-check">
          <input id="webhook-isActive" type="checkbox" className="form-check-input" {...register('isActive')} />
          <label className="form-check-label" htmlFor="webhook-isActive">{t('webhooks.isActive')}</label>
        </div>
      )}
    </FormModal>
  );
};

export default WebhookModal;
