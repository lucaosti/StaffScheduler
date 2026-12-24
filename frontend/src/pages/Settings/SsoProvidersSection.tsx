/**
 * The identity providers people can sign in with — Settings tab for admins.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmModal from '../../components/ConfirmModal';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import { useDeleteSsoProvider, useSsoProvidersQuery } from '../../hooks/useSsoProviders';
import type { SsoProvider } from '../../services/ssoProviderService';
import SsoProviderModal from './SsoProviderModal';

const SsoProvidersSection: React.FC = () => {
  const { t } = useTranslation();
  const providersQuery = useSsoProvidersQuery();
  const remove = useDeleteSsoProvider();
  const [editing, setEditing] = useState<SsoProvider | 'new' | null>(null);
  const [removing, setRemoving] = useState<SsoProvider | null>(null);
  const providers = providersQuery.data ?? [];

  const handleRemove = () => {
    if (removing) remove.mutate(removing.id);
    setRemoving(null);
  };

  return (
    <div className="card">
      <div className="card-header d-flex justify-content-between align-items-center">
        <h5 className="mb-0">{t('sso.title')}</h5>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>
          <i className="bi bi-plus-lg me-1" aria-hidden="true"></i>{t('sso.add')}
        </button>
      </div>
      <div className="card-body">
        <p className="text-muted small">{t('sso.intro')}</p>

        {remove.isError && <ErrorAlert error={remove.error} />}

        <QueryState
          isLoading={providersQuery.isLoading}
          isError={providersQuery.isError}
          error={providersQuery.error}
          onRetry={providersQuery.refetch}
          isEmpty={providers.length === 0}
          empty={<div className="text-muted text-center py-3">{t('sso.empty')}</div>}
        >
          <div className="table-responsive">
            <table className="table table-sm align-middle">
              <thead>
                <tr>
                  <th scope="col">{t('sso.field.name')}</th>
                  <th scope="col">{t('sso.status')}</th>
                  <th scope="col">{t('sso.callbackUrl')}</th>
                  <th scope="col" className="text-end">{t('sso.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((provider) => (
                  <tr key={provider.id}>
                    <td>{provider.name}</td>
                    <td>
                      <span className={`badge ${provider.isActive ? 'bg-success' : 'bg-secondary'}`}>
                        {provider.isActive ? t('sso.active') : t('sso.off')}
                      </span>
                      {!provider.hasClientSecret && (
                        <div className="small text-danger">{t('sso.secretUnreadable')}</div>
                      )}
                    </td>
                    <td><code className="user-select-all">{provider.callbackUrl}</code></td>
                    <td className="text-end text-nowrap">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary me-2"
                        aria-label={t('sso.editOf', { name: provider.name })}
                        onClick={() => setEditing(provider)}
                      >
                        {t('common.edit')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        aria-label={t('sso.deleteOf', { name: provider.name })}
                        onClick={() => setRemoving(provider)}
                      >
                        {t('common.delete')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </QueryState>
      </div>

      {editing && (
        <SsoProviderModal provider={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />
      )}
      <ConfirmModal
        show={removing !== null}
        title={t('sso.deleteTitle')}
        message={t('sso.deleteMessage', { name: removing?.name })}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={handleRemove}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
};

export default SsoProvidersSection;
