/**
 * PolicyList — List of policies with create/toggle/delete actions.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { PolicyKey } from '@staff-scheduler/shared';
import type { CreatePolicyInput, Policy } from '../../services/policyService';
import EmptyState from '../../components/EmptyState';
import PolicyForm from './PolicyForm';
import { NUMBER_FIELDS, SCOPE_LABEL_KEYS } from './policyLabels';

interface Props {
  policies: Policy[];
  busy: boolean;
  canManage: boolean;
  currentUserId: string | number | undefined;
  isAdmin: boolean;
  onCreatePolicy: (input: CreatePolicyInput) => Promise<boolean>;
  onToggleActive: (p: Policy) => void;
  onDeletePolicy: (id: number) => void;
}

const PolicyValue: React.FC<{ policy: Policy }> = ({ policy }) => {
  const { t } = useTranslation();
  if (policy.policyKey === 'manual_assignment_locked') return null;
  if (policy.skillNames) return <>{policy.skillNames}</>;
  const unit = NUMBER_FIELDS[policy.policyKey as PolicyKey];
  const value = unit && (policy.policyValue as Record<string, unknown> | null)?.[unit];
  // A value saved before it was checked is shown as it is.
  return <>{typeof value === 'number' ? `${value} ${t(`policies.list.form.${unit}`)}` : JSON.stringify(policy.policyValue)}</>;
};

const PolicyList: React.FC<Props> = ({
  policies,
  busy,
  canManage,
  currentUserId,
  isAdmin,
  onCreatePolicy,
  onToggleActive,
  onDeletePolicy,
}) => {
  const { t } = useTranslation();
  return (
  <div className="card">
    <div className="card-body">
      {canManage && <PolicyForm busy={busy} onCreate={onCreatePolicy} />}

      {policies.length === 0 ? (
        <EmptyState
          icon="bi-shield"
          title={t('policies.list.empty.title')}
          message={t('policies.list.empty.message')}
        />
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">{t('policies.list.columns.scope')}</th>
              <th scope="col">{t('policies.list.columns.key')}</th>
              <th scope="col">{t('policies.list.columns.value')}</th>
              <th scope="col">{t('policies.list.columns.owner')}</th>
              <th scope="col">{t('policies.list.columns.status')}</th>
              <th scope="col" className="text-end">{t('policies.list.columns.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {policies.map((p) => (
              <tr key={p.id}>
                <td>
                  {t(SCOPE_LABEL_KEYS[p.scopeType])}
                  {p.scopeId !== null && `: ${p.scopeName ?? p.scopeId}`}
                </td>
                {/* A row saved before the keys were checked can have one without a name. */}
                <td>{t(`policies.keys.${p.policyKey}`, p.policyKey)}</td>
                <td><PolicyValue policy={p} /></td>
                <td>{p.imposedByName}</td>
                <td>
                  <span className={`badge ${p.isActive ? 'bg-success' : 'bg-secondary'}`}>
                    {p.isActive ? t('policies.list.status.active') : t('policies.list.status.inactive')}
                  </span>
                </td>
                <td className="text-end">
                  {canManage && (p.imposedByUserId === currentUserId || isAdmin) && (
                    <>
                      <button
                        className="btn btn-sm btn-outline-secondary me-1"
                        onClick={() => onToggleActive(p)}
                        disabled={busy}
                      >
                        {p.isActive ? t('policies.list.deactivate') : t('policies.list.activate')}
                      </button>
                      <button
                        className="btn btn-sm btn-outline-danger"
                        onClick={() => onDeletePolicy(p.id)}
                        disabled={busy}
                      >
                        {t('common.delete')}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  </div>
  );
};

export default PolicyList;
