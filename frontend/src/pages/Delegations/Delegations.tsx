/**
 * Delegations — manage temporary permission transfers to other users.
 *
 * Delegators can grant a subset of their own permissions to a delegate for
 * a bounded time window. All active delegations are visible here. Revoking
 * a delegation marks it inactive in the audit trail.
 *
 * A delegation scoped to one org unit may carry only the codes a unit can
 * bound; the server refuses the rest (422). The form reads that list from the
 * server and, while a unit is set, offers only those permissions and says so —
 * so the refusal is explained before submitting rather than after.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Delegation, CreateDelegationBody } from '../../services/delegationService';
import { useAuth } from '../../contexts/AuthContext';
import { useDelegationsQuery, useDelegationMutations, useUnitDelegableCodesQuery } from '../../hooks/useDelegations';
import { usePeopleQuery } from '../../hooks/useEmployees';
import { useOrgUnitsQuery } from '../../hooks/useOrg';
import PersonOptions from '../../components/PersonOptions';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import ButtonSpinner from '../../components/ButtonSpinner';

const EMPTY_FORM: CreateDelegationBody = {
  delegateeId: 0,
  permissionCodes: [],
  expiresAt: '',
  scopeOrgUnitId: null,
  justification: '',
};

const Delegations: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const permissionLabel = (code: string) => t(`permissions.${code}`, code);
  const delegationsQuery = useDelegationsQuery();
  const items = delegationsQuery.data ?? [];
  const loading = delegationsQuery.isLoading;
  const error = delegationsQuery.isError
    ? (delegationsQuery.error as Error).message ?? t('delegations.loadFailed')
    : null;
  const { create, revoke } = useDelegationMutations();
  const unitDelegable = useUnitDelegableCodesQuery().data ?? [];

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [createError, setCreateError] = useState<string | null>(null);
  const peopleQuery = usePeopleQuery({ enabled: showCreate });
  const unitsQuery = useOrgUnitsQuery();

  // Revoke modal
  const [revokeTarget, setRevokeTarget] = useState<Delegation | null>(null);
  const [revokeNote, setRevokeNote] = useState('');
  const [revokeError, setRevokeError] = useState<string | null>(null);

  // ---------- Create ----------

  const scopedToUnit = form.scopeOrgUnitId != null;
  const mayDelegate = (code: string) => !scopedToUnit || unitDelegable.includes(code);
  const offered = (user?.permissions ?? []).filter((code) => mayDelegate(code) && !form.permissionCodes.includes(code));

  const addPermission = (code: string) => {
    if (code) setForm((f) => ({ ...f, permissionCodes: [...f.permissionCodes, code] }));
  };

  const removePermission = (code: string) => {
    setForm((f) => ({ ...f, permissionCodes: f.permissionCodes.filter((c) => c !== code) }));
  };

  const handleCreate = async () => {
    if (!form.delegateeId || form.delegateeId <= 0) { setCreateError(t('delegations.validation.delegateeRequired')); return; }
    if (form.permissionCodes.length === 0) { setCreateError(t('delegations.validation.permissionRequired')); return; }
    if (!form.expiresAt) { setCreateError(t('delegations.validation.expiryRequired')); return; }
    // Codes chosen before a unit was set are checked again here.
    const unbounded = form.permissionCodes.find((code) => !mayDelegate(code));
    if (unbounded) { setCreateError(t('delegations.validation.notDelegableForUnit', { permission: permissionLabel(unbounded) })); return; }

    setCreateError(null);
    try {
      await create.mutateAsync({
        delegateeId: form.delegateeId,
        permissionCodes: form.permissionCodes,
        expiresAt: new Date(form.expiresAt).toISOString(),
        scopeOrgUnitId: form.scopeOrgUnitId ?? null,
        justification: form.justification?.trim() || null,
      });
      setShowCreate(false);
      setForm({ ...EMPTY_FORM });
    } catch (e) {
      setCreateError((e as Error).message ?? t('delegations.createFailed'));
    }
  };

  // ---------- Revoke ----------

  const openRevoke = (item: Delegation) => {
    setRevokeTarget(item);
    setRevokeNote('');
    setRevokeError(null);
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setRevokeError(null);
    try {
      await revoke.mutateAsync({ id: revokeTarget.id, justification: revokeNote.trim() || null });
      setRevokeTarget(null);
    } catch (e) {
      setRevokeError((e as Error).message ?? t('delegations.revokeFailed'));
    }
  };

  const formatDate = (iso: string | null) => {
    if (!iso) return t('common.emptyValue');
    try { return new Date(iso).toLocaleString(); } catch { return iso; }
  };

  return (
    <div className="container-fluid py-4">
      <div className="row mb-3">
        <div className="col d-flex align-items-center justify-content-between">
          <div>
            <h1 className="h3 mb-0">{t('delegations.title')}</h1>
            <p className="text-muted mb-0 small">{t('delegations.subtitle')}</p>
          </div>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => { setForm({ ...EMPTY_FORM }); setCreateError(null); setShowCreate(true); }}
          >
            <i className="bi bi-plus-lg me-1" aria-hidden="true"></i>{t('delegations.newDelegation')}
          </button>
        </div>
      </div>

      {error && <ErrorAlert message={error} onRetry={() => delegationsQuery.refetch()} />}

      <div className="card">
        <div className="card-body p-0">
          <QueryState
            isLoading={loading}
            isEmpty={items.length === 0}
            empty={
              <div className="text-center text-muted py-5">
                <i className="bi bi-people fs-3 d-block mb-2" aria-hidden="true"></i>
                {t('delegations.empty')}
              </div>
            }
          >
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead className="table-light">
                  <tr>
                    <th scope="col">{t('delegations.columns.from')}</th>
                    <th scope="col">{t('delegations.columns.to')}</th>
                    <th scope="col">{t('delegations.columns.permissions')}</th>
                    <th scope="col">{t('delegations.columns.scopeOrgUnit')}</th>
                    <th scope="col">{t('delegations.columns.active')}</th>
                    <th scope="col">{t('delegations.columns.expires')}</th>
                    <th scope="col" className="text-end">{t('delegations.columns.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td className="small">{item.delegatorName}</td>
                      <td className="small">{item.delegateeName}</td>
                      <td>
                        <div className="d-flex flex-wrap gap-1">
                          {item.permissionCodes.map((code) => (
                            <span key={code} className="badge bg-primary-subtle text-primary small">{permissionLabel(code)}</span>
                          ))}
                        </div>
                      </td>
                      <td className="small text-muted">
                        {item.scopeOrgUnitName ?? t('delegations.global')}
                      </td>
                      <td>
                        <span className={`badge ${item.isActive ? 'bg-success' : 'bg-secondary'}`}>
                          {item.isActive ? t('delegations.status.active') : t('delegations.status.inactive')}
                        </span>
                      </td>
                      <td className="small text-muted text-nowrap">{formatDate(item.expiresAt)}</td>
                      <td className="text-end">
                        {/* The server lets only who gave a delegation take it back. */}
                        {item.isActive && item.delegatorId === user?.id && (
                          <button
                            className="btn btn-sm btn-outline-danger"
                            onClick={() => openRevoke(item)}
                            aria-label={t('delegations.revokeAriaLabel', { name: item.delegateeName })}
                          >
                            <i className="bi bi-x-circle me-1" aria-hidden="true"></i>{t('delegations.revoke')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </QueryState>
        </div>
      </div>

      {/* Create Modal. Both modals paint their dim scrim as the .modal's own
          background, as in ConfirmModal: a `.modal-backdrop` child sat above
          the dialog inside .modal's stacking context and swallowed every
          click (#941). */}
      {showCreate && (
        <div className="modal d-block" tabIndex={-1} role="dialog" aria-modal="true" aria-label={t('delegations.newDelegation')} style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
          <div className="modal-dialog modal-lg">
            <div className="modal-content">
              <div className="modal-header">
                <h5 className="modal-title">{t('delegations.newDelegation')}</h5>
                <button type="button" className="btn-close" aria-label={t('common.close')} onClick={() => setShowCreate(false)}></button>
              </div>
              <div className="modal-body">
                {createError && (
                  <div className="alert alert-danger py-2 small" role="alert">{createError}</div>
                )}
                {peopleQuery.isError && <ErrorAlert error={peopleQuery.error} onRetry={peopleQuery.refetch} />}
                {unitsQuery.isError && <ErrorAlert error={unitsQuery.error} onRetry={unitsQuery.refetch} />}
                <div className="row g-3">
                  <div className="col-md-6">
                    <label htmlFor="delegDelegatee" className="form-label">{t('delegations.form.delegatee')} <span className="text-danger">*</span></label>
                    <select
                      id="delegDelegatee"
                      className="form-select"
                      value={form.delegateeId || ''}
                      onChange={(e) => setForm((f) => ({ ...f, delegateeId: Number(e.target.value) }))}
                    >
                      <option value="">{t('delegations.form.chooseDelegatee')}</option>
                      <PersonOptions people={(peopleQuery.data ?? []).filter((p) => Number(p.id) !== user?.id)} />
                    </select>
                  </div>
                  <div className="col-md-6">
                    <label htmlFor="delegExpiry" className="form-label">{t('delegations.form.expiresAt')} <span className="text-danger">*</span></label>
                    <input
                      id="delegExpiry"
                      type="datetime-local"
                      className="form-control"
                      value={form.expiresAt}
                      onChange={(e) => setForm((f) => ({ ...f, expiresAt: e.target.value }))}
                    />
                  </div>
                  <div className="col-12">
                    <label htmlFor="delegPermission" className="form-label">{t('delegations.form.permissions')} <span className="text-danger">*</span></label>
                    <select
                      id="delegPermission"
                      className="form-select"
                      value=""
                      onChange={(e) => addPermission(e.target.value)}
                    >
                      <option value="">{t('delegations.form.addPermission')}</option>
                      {offered.map((code) => <option key={code} value={code}>{permissionLabel(code)}</option>)}
                    </select>
                    {form.permissionCodes.length > 0 && (
                      <div className="d-flex flex-wrap gap-1 mt-2">
                        {form.permissionCodes.map((code) => (
                          <span key={code} className="badge bg-primary d-flex align-items-center gap-1">
                            {permissionLabel(code)}
                            <button
                              type="button"
                              className="btn-close btn-close-white"
                              aria-label={t('delegations.form.removePermissionAriaLabel', { permission: permissionLabel(code) })}
                              onClick={() => removePermission(code)}
                              style={{ fontSize: '0.55rem' }}
                            ></button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="col-md-6">
                    <label htmlFor="delegScopeOrgUnit" className="form-label">{t('delegations.form.scopeOrgUnit')}</label>
                    <select
                      id="delegScopeOrgUnit"
                      className="form-select"
                      value={form.scopeOrgUnitId ?? ''}
                      onChange={(e) => setForm((f) => ({ ...f, scopeOrgUnitId: Number(e.target.value) || null }))}
                    >
                      <option value="">{t('delegations.global')}</option>
                      {(unitsQuery.data?.units ?? []).filter((unit) => unit.isActive).map((unit) => (
                        <option key={unit.id} value={unit.id}>{unit.name}</option>
                      ))}
                    </select>
                    {scopedToUnit && (
                      <div className="form-text" data-testid="unit-scope-hint">
                        {t('delegations.form.unitScopeHint')}
                      </div>
                    )}
                  </div>
                  <div className="col-12">
                    <label htmlFor="delegJustification" className="form-label">{t('delegations.form.justification')} <span className="text-muted small">{t('delegations.form.optional')}</span></label>
                    <textarea
                      id="delegJustification"
                      className="form-control"
                      rows={2}
                      value={form.justification ?? ''}
                      onChange={(e) => setForm((f) => ({ ...f, justification: e.target.value }))}
                      placeholder={t('delegations.form.justificationPlaceholder')}
                    />
                  </div>
                </div>
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={() => setShowCreate(false)}>{t('common.cancel')}</button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleCreate}
                  disabled={create.isPending}
                  aria-label={t('delegations.form.submitAriaLabel')}
                >
                  {create.isPending ? (
                    <><ButtonSpinner />{t('delegations.saving')}</>
                  ) : t('delegations.create')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Revoke Modal */}
      {revokeTarget && (
        <div
          className="modal d-block"
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={t('delegations.revokeAriaLabel', { name: revokeTarget.delegateeName })}
          style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
        >
          <div className="modal-dialog">
            <div className="modal-content">
              <div className="modal-header">
                <h5 className="modal-title">{t('delegations.revokeAriaLabel', { name: revokeTarget.delegateeName })}</h5>
                <button type="button" className="btn-close" aria-label={t('common.close')} onClick={() => setRevokeTarget(null)}></button>
              </div>
              <div className="modal-body">
                {revokeError && (
                  <div className="alert alert-danger py-2 small" role="alert">{revokeError}</div>
                )}
                <p className="small text-muted mb-3">
                  {t('delegations.revokeWarning')}
                </p>
                <div>
                  <label htmlFor="revokeNote" className="form-label">
                    {t('delegations.form.justification')} <span className="text-muted small">{t('delegations.form.optional')}</span>
                  </label>
                  <textarea
                    id="revokeNote"
                    className="form-control"
                    rows={3}
                    value={revokeNote}
                    onChange={(e) => setRevokeNote(e.target.value)}
                    placeholder={t('delegations.revokeReasonPlaceholder')}
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={() => setRevokeTarget(null)}>{t('common.cancel')}</button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={handleRevoke}
                  disabled={revoke.isPending}
                  aria-label={t('delegations.confirmRevokeAriaLabel')}
                >
                  {revoke.isPending ? (
                    <><ButtonSpinner />{t('delegations.revoking')}</>
                  ) : t('delegations.revoke')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Delegations;
