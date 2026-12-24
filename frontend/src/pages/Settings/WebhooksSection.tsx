/**
 * The endpoints told about events by signed requests — Settings tab for admins.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmModal from '../../components/ConfirmModal';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import { useWebhookMutations, useWebhooksQuery } from '../../hooks/useWebhooks';
import type { WebhookSubscription } from '../../services/webhookService';
import WebhookDeliveries from './WebhookDeliveries';
import WebhookModal from './WebhookModal';

const WebhooksSection: React.FC = () => {
  const { t } = useTranslation();
  const webhooksQuery = useWebhooksQuery();
  const { remove } = useWebhookMutations();
  const [editing, setEditing] = useState<WebhookSubscription | 'new' | null>(null);
  const [removing, setRemoving] = useState<WebhookSubscription | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const webhooks = webhooksQuery.data ?? [];
  const open = webhooks.find((w) => w.id === openId);

  const handleRemove = () => {
    if (removing) remove.mutate(removing.id);
    setRemoving(null);
  };

  return (
    <div className="card">
      <div className="card-header d-flex justify-content-between align-items-center">
        <h5 className="mb-0">{t('webhooks.title')}</h5>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>
          {t('webhooks.add')}
        </button>
      </div>
      <div className="card-body">
        <p className="text-muted small">{t('webhooks.intro')}</p>

        {secret && (
          <div className="alert alert-success" role="status">
            <label className="form-label" htmlFor="webhook-secret">{t('webhooks.secret')}</label>
            <input
              id="webhook-secret"
              className="form-control font-monospace"
              value={secret}
              onFocus={(e) => e.target.select()}
              readOnly
            />
          </div>
        )}
        {remove.isError && <ErrorAlert error={remove.error} />}

        <QueryState
          isLoading={webhooksQuery.isLoading}
          isError={webhooksQuery.isError}
          error={webhooksQuery.error}
          onRetry={webhooksQuery.refetch}
          isEmpty={webhooks.length === 0}
          empty={<div className="text-muted text-center py-3">{t('webhooks.empty')}</div>}
        >
          <div className="table-responsive">
            <table className="table table-sm align-middle">
              <thead>
                <tr>
                  <th scope="col">{t('webhooks.url')}</th>
                  <th scope="col">{t('webhooks.events')}</th>
                  <th scope="col">{t('webhooks.status')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {webhooks.map((webhook) => (
                  <tr key={webhook.id}>
                    <td className="text-break">{webhook.url}</td>
                    <td>{webhook.eventTypes.map((event) => t(`webhooks.event.${event}`)).join(', ')}</td>
                    <td>
                      <span className={`badge ${webhook.isActive ? 'bg-success' : 'bg-secondary'}`}>
                        {webhook.isActive ? t('webhooks.active') : t('webhooks.off')}
                      </span>
                    </td>
                    <td className="text-end">
                      <div className="d-flex flex-wrap justify-content-end gap-2">
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-secondary"
                          aria-expanded={openId === webhook.id}
                          onClick={() => setOpenId(openId === webhook.id ? null : webhook.id)}
                        >
                          {t('webhooks.deliveries')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-primary"
                          onClick={() => setEditing(webhook)}
                        >
                          {t('common.edit')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-danger"
                          onClick={() => setRemoving(webhook)}
                        >
                          {t('common.delete')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </QueryState>

        {open && <WebhookDeliveries webhook={open} />}
      </div>

      {editing && (
        <WebhookModal
          webhook={editing === 'new' ? undefined : editing}
          onCreated={setSecret}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmModal
        show={removing !== null}
        title={t('webhooks.deleteTitle')}
        message={t('webhooks.deleteMessage', { url: removing?.url })}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={handleRemove}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
};

export default WebhooksSection;
