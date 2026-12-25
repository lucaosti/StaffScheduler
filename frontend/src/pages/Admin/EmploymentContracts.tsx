/**
 * Employment contracts — the working-time limits, and who is on which.
 *
 * WHY THIS IS PLAINLY A MANAGER'S SCREEN. These limits are hard constraints
 * the optimizer enforces and are legally bounded in most jurisdictions. They
 * used to live on `user_preferences`, which is how an employee came to be able
 * to raise their own legal maximums — the defect the whole entity exists to
 * make impossible. Nothing here is self-service, and the page says so rather
 * than relying on the reader inferring it from a permission they cannot see.
 *
 * WHY A BLANK LIMIT IS SHOWN AS "not constrained" RATHER THAN AS ZERO OR A
 * DASH. `null` means this contract does not bound that limit, and the caller
 * falls back to their historical default — which is a different statement from
 * "zero hours" and from "unknown". Getting that wrong in a form is how someone
 * accidentally caps a colleague at no hours at all.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import QueryState from '../../components/QueryState';
import { useContractsQuery, useContractMutations } from '../../hooks/useEmploymentContracts';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import type { EmploymentContract } from '../../services/employmentContractService';
import ContractAssignments from './ContractAssignments';

type LimitKey =
  | 'maxHoursPerWeek'
  | 'minHoursPerWeek'
  | 'maxHoursPerDay'
  | 'maxConsecutiveDays'
  | 'minHoursBetweenShifts'
  | 'minConsecutiveDaysOff'
  | 'minDaysOffPerPeriod';

const LIMIT_KEYS: Array<{ key: LimitKey; labelKey: string }> = [
  { key: 'maxHoursPerWeek', labelKey: 'admin.employmentContracts.limits.maxHoursPerWeek' },
  { key: 'minHoursPerWeek', labelKey: 'admin.employmentContracts.limits.minHoursPerWeek' },
  { key: 'maxHoursPerDay', labelKey: 'admin.employmentContracts.limits.maxHoursPerDay' },
  { key: 'maxConsecutiveDays', labelKey: 'admin.employmentContracts.limits.maxConsecutiveDays' },
  { key: 'minHoursBetweenShifts', labelKey: 'admin.employmentContracts.limits.minHoursBetweenShifts' },
  { key: 'minConsecutiveDaysOff', labelKey: 'admin.employmentContracts.limits.minConsecutiveDaysOff' },
  { key: 'minDaysOffPerPeriod', labelKey: 'admin.employmentContracts.limits.minDaysOffPerPeriod' },
];


const EmploymentContracts: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { message, run: act } = useActionFeedback();
  const canManage = can(user, 'preferences.manage');

  const LIMITS = LIMIT_KEYS.map(({ key, labelKey }) => ({ key, label: t(labelKey) }));

  const [name, setName] = useState('');
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [nightWork, setNightWork] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);

  const contracts = useContractsQuery();
  const { create, update } = useContractMutations();

  const fillForm = (contract?: EmploymentContract) => {
    setEditingId(contract?.id ?? null);
    setName(contract?.name ?? '');
    setNightWork(contract?.nightWork ?? false);
    setLimits(Object.fromEntries(LIMITS.map(({ key }) => [key, String(contract?.[key] ?? '')])));
  };

  const submitContract = async (e: React.FormEvent) => {
    e.preventDefault();
    // An empty field means "this contract does not constrain it", so it is
    // omitted rather than sent as 0 — which would cap someone at nothing. An
    // edit sends null, because an omitted limit keeps its stored value.
    const body: Parameters<typeof create.mutateAsync>[0] = { name, nightWork };
    for (const { key } of LIMITS) {
      const raw = limits[key as string];
      if (raw) body[key] = Number(raw);
      else if (editingId !== null) body[key] = null;
    }
    const saved = await act(
      editingId === null ? create.mutateAsync(body) : update.mutateAsync({ id: editingId, ...body })
    );
    if (saved) fillForm();
  };

  return (
    <div className="container-fluid py-3">
      <h1 className="h4 mb-1">{t('admin.employmentContracts.title')}</h1>
      <p className="text-muted">
        {t('admin.employmentContracts.subtitle')}
      </p>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      {canManage && (
        <form className="row g-2 align-items-end mb-4" onSubmit={submitContract}>
          <div className="col-md-3">
            <label className="form-label" htmlFor="contract-name">{t('admin.employmentContracts.form.name')}</label>
            <input
              id="contract-name"
              className="form-control"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>
          {LIMITS.map(({ key, label }) => (
            <div className="col-auto" key={String(key)}>
              <label className="form-label" htmlFor={`contract-${String(key)}`}>{label}</label>
              <input
                id={`contract-${String(key)}`}
                type="number"
                min={0}
                className="form-control"
                placeholder={t('common.emptyValue')}
                value={limits[key as string] ?? ''}
                onChange={(e) => setLimits({ ...limits, [key as string]: e.target.value })}
              />
            </div>
          ))}
          <div className="col-auto form-check ms-2 mb-2">
            <input
              id="contract-nightWork"
              type="checkbox"
              className="form-check-input"
              checked={nightWork}
              onChange={(e) => setNightWork(e.target.checked)}
            />
            <label className="form-check-label" htmlFor="contract-nightWork">{t('admin.employmentContracts.nightWork')}</label>
          </div>
          <div className="col-auto">
            <button type="submit" className="btn btn-primary" disabled={create.isPending || update.isPending}>
              {editingId === null ? t('admin.employmentContracts.form.addContract') : t('common.save')}
            </button>
            {editingId !== null && (
              <button type="button" className="btn btn-secondary ms-2" onClick={() => fillForm()}>
                {t('common.cancel')}
              </button>
            )}
          </div>
        </form>
      )}

      <QueryState
        isLoading={contracts.isLoading}
        isError={contracts.isError}
        error={contracts.error}
        onRetry={contracts.refetch}
        isEmpty={(contracts.data?.length ?? 0) === 0}
        loadingMessage={t('admin.employmentContracts.loadingContracts')}
        empty={<p className="text-muted">{t('admin.employmentContracts.emptyContracts')}</p>}
      >
        <table className="table table-sm align-middle mb-4">
          <thead>
            <tr>
              <th>{t('admin.employmentContracts.form.name')}</th>
              {LIMITS.map(({ key, label }) => (
                <th key={String(key)}>{label}</th>
              ))}
              <th>{t('admin.employmentContracts.table.status')}</th>
              {canManage && <th />}
            </tr>
          </thead>
          <tbody>
            {(contracts.data ?? []).map((c) => (
              <tr key={c.id}>
                <td>
                  {c.name}
                  {c.nightWork && <div className="small text-muted">{t('admin.employmentContracts.nightWork')}</div>}
                </td>
                {LIMITS.map(({ key }) => (
                  <td key={String(key)}>
                    {c[key] === null || c[key] === undefined ? (
                      // Not "0" and not "—": the contract does not bound this,
                      // and the caller falls back to their default.
                      <span className="text-muted">{t('admin.employmentContracts.notConstrained')}</span>
                    ) : (
                      String(c[key])
                    )}
                  </td>
                ))}
                <td>
                  <span className={`badge ${c.isActive ? 'bg-success' : 'bg-secondary'}`}>
                    {c.isActive ? t('admin.employmentContracts.status.active') : t('admin.employmentContracts.status.inactive')}
                  </span>
                </td>
                {canManage && (
                  <td className="text-end">
                    <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => fillForm(c)}>
                      {t('common.edit')}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </QueryState>

      {canManage && <ContractAssignments contracts={contracts.data ?? []} />}
    </div>
  );
};

export default EmploymentContracts;
