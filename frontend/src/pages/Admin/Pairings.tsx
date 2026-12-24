/**
 * Pairing rules: who may not share a shift, and who works only next to
 * someone else. The text says what the engines do: generation holds both kinds
 * as hard rules, and nothing else reads them.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmModal from '../../components/ConfirmModal';
import EmptyState from '../../components/EmptyState';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import { usePairingMutations, usePairingsQuery } from '../../hooks/usePairings';
import type { Pairing } from '../../services/pairingService';
import PairingModal, { PAIRING_KINDS } from './PairingModal';
import PairingReasonModal from './PairingReasonModal';

const Pairings: React.FC = () => {
  const { t } = useTranslation();
  const pairings = usePairingsQuery();
  const { remove } = usePairingMutations();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Pairing | null>(null);
  const [deleting, setDeleting] = useState<Pairing | null>(null);

  const sentence = ({ kind, userName, otherUserName }: Pairing) =>
    t(`admin.pairings.sentence.${kind}`, { first: userName, second: otherUserName });

  return (
    <div className="container-fluid py-3">
      <div className="d-flex justify-content-between align-items-start mb-3">
        <h1 className="h4">{t('admin.pairings.title')}</h1>
        <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
          {t('admin.pairings.add')}
        </button>
      </div>

      <dl>
        {PAIRING_KINDS.map((kind) => (
          <React.Fragment key={kind}>
            <dt>{t(`admin.pairings.kind.${kind}`)}</dt>
            <dd>{t(`admin.pairings.help.${kind}`)}</dd>
          </React.Fragment>
        ))}
      </dl>
      <p>{t('admin.pairings.hardRule')}</p>
      <p className="alert alert-warning">{t('admin.pairings.notChecked')}</p>

      {remove.error && <ErrorAlert error={remove.error} />}

      <QueryState
        isLoading={pairings.isLoading}
        isError={pairings.isError}
        error={pairings.error}
        onRetry={pairings.refetch}
        isEmpty={(pairings.data?.length ?? 0) === 0}
        empty={
          <EmptyState
            icon="bi-people"
            title={t('admin.pairings.emptyTitle')}
            message={t('admin.pairings.emptyMessage')}
          />
        }
      >
        <table className="table align-middle">
          <thead>
            <tr>
              <th scope="col">{t('admin.pairings.rule')}</th>
              <th scope="col">{t('admin.pairings.reason')}</th>
              <th scope="col" className="text-end">{t('admin.pairings.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {(pairings.data ?? []).map((pairing) => (
              <tr key={pairing.id}>
                <td>{sentence(pairing)}</td>
                <td>{pairing.reason ?? t('common.emptyValue')}</td>
                <td className="text-end">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary me-2"
                    onClick={() => setEditing(pairing)}
                  >
                    {t('admin.pairings.editReason')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger"
                    disabled={remove.isPending}
                    onClick={() => setDeleting(pairing)}
                  >
                    {t('common.delete')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </QueryState>

      {adding && <PairingModal onClose={() => setAdding(false)} />}
      {editing && <PairingReasonModal pairing={editing} onClose={() => setEditing(null)} />}
      <ConfirmModal
        show={deleting !== null}
        title={t('admin.pairings.deleteTitle')}
        message={deleting ? sentence(deleting) : ''}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          remove.mutate(deleting!.id);
          setDeleting(null);
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
};

export default Pairings;
