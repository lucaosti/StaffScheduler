/**
 * The latest deliveries of one webhook, and why any of them failed.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import QueryState from '../../components/QueryState';
import { useWebhookDeliveriesQuery } from '../../hooks/useWebhooks';
import type { WebhookSubscription } from '../../services/webhookService';

const STATUS_BADGE = { pending: 'bg-secondary', sent: 'bg-success', failed: 'bg-danger' } as const;

const WebhookDeliveries: React.FC<{ webhook: WebhookSubscription }> = ({ webhook }) => {
  const { t } = useTranslation();
  const deliveries = useWebhookDeliveriesQuery(webhook.id);

  return (
    <section className="mt-4" aria-label={t('webhooks.deliveries')}>
      <h6>{t('webhooks.deliveriesOf', { url: webhook.url })}</h6>
      <QueryState
        isLoading={deliveries.isLoading}
        isError={deliveries.isError}
        error={deliveries.error}
        onRetry={deliveries.refetch}
        isEmpty={deliveries.data?.length === 0}
        empty={<p className="text-muted">{t('webhooks.noDeliveries')}</p>}
      >
        <div className="table-responsive">
          <table className="table table-sm align-middle">
            <thead>
              <tr>
                <th scope="col">{t('webhooks.when')}</th>
                <th scope="col">{t('webhooks.eventColumn')}</th>
                <th scope="col">{t('webhooks.status')}</th>
                <th scope="col">{t('webhooks.attempts')}</th>
                <th scope="col">{t('webhooks.answer')}</th>
              </tr>
            </thead>
            <tbody>
              {(deliveries.data ?? []).map((d) => (
                <tr key={d.id}>
                  <td>{new Date(d.createdAt).toLocaleString()}</td>
                  <td>{t(`webhooks.event.${d.eventType}`)}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[d.status]}`}>{t(`webhooks.status.${d.status}`)}</span>
                  </td>
                  <td>{d.attempts}</td>
                  <td>{d.status === 'sent' ? d.responseStatus : d.lastError}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </QueryState>
    </section>
  );
};

export default WebhookDeliveries;
