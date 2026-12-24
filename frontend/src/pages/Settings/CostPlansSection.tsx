/**
 * Setting the labor-cost target an administrator compares actual spend
 * against, per department per period.
 *
 * WHY A PLAIN LIST + FORM RATHER THAN A DEDICATED PAGE. A cost plan is one
 * number (a target amount) attached to a department and a period; the same
 * proportion `FieldPolicySection` already applies to a comparably small
 * admin surface. The comparison itself lives on the Dashboard, next to the
 * actual-cost figure — this is only where the target gets set.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import QueryState from '../../components/QueryState';
import { useDepartmentsQuery } from '../../hooks/useDepartments';
import {
  useCostPlansQuery,
  useCreateCostPlan,
  useDeleteCostPlan,
  useUpdateCostPlan,
} from '../../hooks/useCostPlans';
import type { CostPlan } from '../../services/costPlanService';
import { useFormatCurrency } from '../../hooks/useSystemSettings';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';

interface Draft {
  departmentId: string;
  startDate: string;
  endDate: string;
  targetAmount: string;
}

const EMPTY_DRAFT: Draft = { departmentId: '', startDate: '', endDate: '', targetAmount: '' };

const CostPlansSection: React.FC = () => {
  const { t } = useTranslation();
  const formatCurrency = useFormatCurrency();
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [editingId, setEditingId] = useState<number | null>(null);
  const { success: message, error, run, setSuccess: setMessage, setError } = useSettingsSectionSave();

  const plansQuery = useCostPlansQuery();
  const departmentsQuery = useDepartmentsQuery();
  const create = useCreateCostPlan();
  const update = useUpdateCostPlan();
  const remove = useDeleteCostPlan();

  const departments = departmentsQuery.data ?? [];
  const plans = plansQuery.data ?? [];

  const departmentName = (id: number) =>
    departments.find((d) => Number(d.id) === id)?.name ?? `#${id}`;

  const startEditing = (plan: CostPlan) => {
    setMessage(null);
    setError(null);
    setEditingId(plan.id);
    setDraft({
      departmentId: String(plan.departmentId),
      startDate: plan.startDate,
      endDate: plan.endDate,
      targetAmount: String(plan.targetAmount),
    });
  };

  const resetForm = () => {
    setDraft(EMPTY_DRAFT);
    setEditingId(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const targetAmount = Number(draft.targetAmount);
    const ok = await run(
      () =>
        editingId !== null
          ? update.mutateAsync({ id: editingId, targetAmount })
          : create.mutateAsync({
              departmentId: Number(draft.departmentId),
              startDate: draft.startDate,
              endDate: draft.endDate,
              targetAmount,
            }),
      editingId !== null ? t('settings.costPlans.updated') : t('settings.costPlans.created'),
      t('settings.costPlans.saveFailed')
    );
    if (ok) resetForm();
  };

  const handleDelete = async (plan: CostPlan) => {
    if (!window.confirm(t('settings.costPlans.confirmRemove', { department: departmentName(plan.departmentId) }))) return;
    await run(() => remove.mutateAsync(plan.id), t('settings.costPlans.removed'), t('settings.costPlans.removeFailed'));
  };

  return (
    <div className="card">
      <div className="card-header">
        <h5 className="mb-0">{t('settings.costPlans.title')}</h5>
      </div>
      <div className="card-body">
        <p className="text-muted small">
          {t('settings.costPlans.intro')}
        </p>

        {message && (
          <div className="alert alert-success py-2" role="status">
            {message}
          </div>
        )}
        {error && (
          <div className="alert alert-danger py-2" role="alert">
            {error}
          </div>
        )}

        <QueryState
          isLoading={plansQuery.isLoading}
          isError={plansQuery.isError}
          error={plansQuery.error}
          onRetry={plansQuery.refetch}
          loadingMessage={t('settings.costPlans.loading')}
        >
          <div className="table-responsive">
            <table className="table table-sm align-middle">
              <thead>
                <tr>
                  <th scope="col">{t('settings.costPlans.department')}</th>
                  <th scope="col">{t('settings.costPlans.period')}</th>
                  <th scope="col">{t('settings.costPlans.target')}</th>
                  <th scope="col"></th>
                </tr>
              </thead>
              <tbody>
                {plans.length === 0 && (
                  <tr>
                    <td colSpan={4} className="text-muted text-center">
                      {t('settings.costPlans.none')}
                    </td>
                  </tr>
                )}
                {plans.map((plan) => (
                  <tr key={plan.id}>
                    <td>{departmentName(plan.departmentId)}</td>
                    <td className="small text-muted">
                      {plan.startDate} – {plan.endDate}
                    </td>
                    <td>{formatCurrency(plan.targetAmount)}</td>
                    <td className="text-end">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary me-2"
                        onClick={() => startEditing(plan)}
                      >
                        {t('common.edit')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        onClick={() => handleDelete(plan)}
                      >
                        {t('common.remove')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </QueryState>

        <form className="border rounded p-3 mt-3" onSubmit={handleSubmit}>
          <h6 className="mb-3">{editingId !== null ? t('settings.costPlans.edit') : t('settings.costPlans.new')}</h6>
          <div className="row g-3">
            <div className="col-md-3">
              <label className="form-label" htmlFor="cost-plan-department">
                {t('settings.costPlans.department')}
              </label>
              <select
                id="cost-plan-department"
                className="form-select"
                required
                disabled={editingId !== null}
                value={draft.departmentId}
                onChange={(e) => setDraft({ ...draft, departmentId: e.target.value })}
              >
                <option value="" disabled>
                  {t('settings.costPlans.select')}
                </option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-md-3">
              <label className="form-label" htmlFor="cost-plan-start">
                {t('settings.costPlans.startDate')}
              </label>
              <input
                id="cost-plan-start"
                type="date"
                className="form-control"
                required
                disabled={editingId !== null}
                value={draft.startDate}
                onChange={(e) => setDraft({ ...draft, startDate: e.target.value })}
              />
            </div>
            <div className="col-md-3">
              <label className="form-label" htmlFor="cost-plan-end">
                {t('settings.costPlans.endDate')}
              </label>
              <input
                id="cost-plan-end"
                type="date"
                className="form-control"
                required
                disabled={editingId !== null}
                value={draft.endDate}
                onChange={(e) => setDraft({ ...draft, endDate: e.target.value })}
              />
            </div>
            <div className="col-md-3">
              <label className="form-label" htmlFor="cost-plan-amount">
                {t('settings.costPlans.targetAmount')}
              </label>
              <input
                id="cost-plan-amount"
                type="number"
                min={0}
                step="0.01"
                className="form-control"
                required
                value={draft.targetAmount}
                onChange={(e) => setDraft({ ...draft, targetAmount: e.target.value })}
              />
            </div>
          </div>
          <div className="mt-3 d-flex gap-2">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={create.isPending || update.isPending}
            >
              {create.isPending || update.isPending ? t('common.saving') : editingId !== null ? t('common.save') : t('common.create')}
            </button>
            {editingId !== null && (
              <button type="button" className="btn btn-link" onClick={resetForm}>
                {t('common.cancel')}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};

export default CostPlansSection;
