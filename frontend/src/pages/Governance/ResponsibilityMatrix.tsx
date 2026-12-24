/**
 * ResponsibilityMatrix — configure who is responsible for what over which
 * subject group. Visible to users with `responsibility.read`; editable by
 * users with `responsibility.manage`. See Governance.tsx.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  ResponsibilityRule,
  CreateResponsibilityRuleInput,
  ResponsibilitySubjectType,
} from '../../services/responsibilityService';
import {
  useResponsibilityRulesQuery,
  useResponsibilityRuleMutations,
  useRuleOptionsQuery,
} from '../../hooks/useGovernance';
import { useOrgUnitsQuery } from '../../hooks/useOrg';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import ErrorAlert from '../../components/ErrorAlert';
import OrgUnitSelect from '../../components/OrgUnitSelect';
import QueryState from '../../components/QueryState';

const SUBJECT_TYPE_LABEL_KEYS: Record<ResponsibilitySubjectType, string> = {
  org_unit: 'governance.subjectTypes.orgUnit',
  department: 'governance.subjectTypes.department',
  role: 'governance.subjectTypes.role',
  all: 'governance.subjectTypes.all',
};

interface Props {
  canManage: boolean;
}

const ResponsibilityMatrix: React.FC<Props> = ({ canManage }) => {
  const { t } = useTranslation();
  const { message, setMessage, run: act } = useActionFeedback();

  const [showRuleForm, setShowRuleForm] = useState(false);
  const [ruleForm, setRuleForm] = useState<CreateResponsibilityRuleInput>({
    subjectType: 'department',
    permissionCode: '',
    responsibleOrgUnitId: 0,
  });

  // The mutations below invalidate the cached query on success, so the list refreshes itself.
  const rulesQuery = useResponsibilityRulesQuery(true);
  const rules = rulesQuery.data ?? [];
  const optionsQuery = useRuleOptionsQuery();
  const { permissionCodes = [], departments = [], roles = [] } = optionsQuery.data ?? {};
  const unitsQuery = useOrgUnitsQuery();
  const subjects: Record<ResponsibilitySubjectType, Array<{ id: number; name: string }>> = {
    org_unit: unitsQuery.data?.units ?? [],
    department: departments,
    role: roles,
    all: [],
  };
  const nameOf = (type: ResponsibilitySubjectType, id: number): string =>
    subjects[type].find((subject) => subject.id === id)?.name ?? `#${id}`;
  // A department no longer in use keeps its name in the table but is not offered.
  const offered = ruleForm.subjectType === 'department' ? departments.filter((d) => d.isActive) : subjects[ruleForm.subjectType];
  const { create: createRule, update: updateRule, remove: removeRule } = useResponsibilityRuleMutations();
  const busy = createRule.isPending || updateRule.isPending || removeRule.isPending;

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleForm.permissionCode || !ruleForm.responsibleOrgUnitId) return;
    await act(
      createRule.mutateAsync(ruleForm).then(() => {
        setShowRuleForm(false);
        setRuleForm({ subjectType: 'department', permissionCode: '', responsibleOrgUnitId: 0 });
      })
    );
  };

  const handleToggleRule = (rule: ResponsibilityRule) =>
    act(updateRule.mutateAsync({ id: rule.id, isActive: !rule.isActive }));

  const handleDeleteRule = (id: number) => {
    if (!window.confirm(t('governance.matrix.confirmDelete'))) return;
    return act(removeRule.mutateAsync(id));
  };

  return (
    <div>
      {message && (
        <div className="alert alert-danger alert-dismissible">
          {message}
          <button className="btn-close" onClick={() => setMessage(null)} />
        </div>
      )}

      <div className="d-flex justify-content-between align-items-center mb-3">
        <h5 className="mb-0">{t('governance.matrix.activeRules')}</h5>
        {canManage && (
          <button className="btn btn-primary btn-sm" onClick={() => setShowRuleForm(!showRuleForm)}>
            <i className="bi bi-plus-lg me-1" />
            {t('governance.matrix.addRule')}
          </button>
        )}
      </div>

      {showRuleForm && canManage && (
        <div className="card mb-4">
          <div className="card-body">
            <h6 className="card-title">{t('governance.matrix.newRuleTitle')}</h6>
            {optionsQuery.isError && <ErrorAlert error={optionsQuery.error} onRetry={optionsQuery.refetch} />}
            <form onSubmit={handleCreateRule}>
              <div className="row g-3">
                <div className="col-md-3">
                  <label className="form-label" htmlFor="rule-subject-type">{t('governance.matrix.form.subjectType')}</label>
                  <select
                    id="rule-subject-type"
                    className="form-select"
                    value={ruleForm.subjectType}
                    onChange={e => setRuleForm(f => ({ ...f, subjectType: e.target.value as ResponsibilitySubjectType, subjectId: undefined }))}
                  >
                    {(Object.keys(SUBJECT_TYPE_LABEL_KEYS) as ResponsibilitySubjectType[]).map((v) => (
                      <option key={v} value={v}>{t(SUBJECT_TYPE_LABEL_KEYS[v])}</option>
                    ))}
                  </select>
                </div>
                {ruleForm.subjectType === 'org_unit' && (
                  <div className="col-md-2">
                    <OrgUnitSelect
                      label={t('governance.matrix.form.subject')}
                      value={ruleForm.subjectId ?? undefined}
                      onChange={subjectId => setRuleForm(f => ({ ...f, subjectId }))}
                    />
                  </div>
                )}
                {(ruleForm.subjectType === 'department' || ruleForm.subjectType === 'role') && (
                  <div className="col-md-2">
                    <label className="form-label" htmlFor="rule-subject">{t('governance.matrix.form.subject')}</label>
                    <select
                      id="rule-subject"
                      className="form-select"
                      value={ruleForm.subjectId ?? ''}
                      onChange={e => setRuleForm(f => ({ ...f, subjectId: Number(e.target.value) || undefined }))}
                      required
                    >
                      <option value="">{t('governance.matrix.form.choose')}</option>
                      {offered.map(subject => (
                        <option key={subject.id} value={subject.id}>{subject.name}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="col-md-3">
                  <label className="form-label" htmlFor="rule-permission">{t('governance.matrix.form.permission')}</label>
                  <select
                    id="rule-permission"
                    className="form-select"
                    value={ruleForm.permissionCode}
                    onChange={e => setRuleForm(f => ({ ...f, permissionCode: e.target.value }))}
                    required
                  >
                    <option value="">{t('governance.matrix.form.choose')}</option>
                    {permissionCodes.map(code => <option key={code} value={code}>{code}</option>)}
                  </select>
                </div>
                <div className="col-md-2">
                  <OrgUnitSelect
                    label={t('governance.matrix.form.responsibleOrgUnit')}
                    value={ruleForm.responsibleOrgUnitId || undefined}
                    onChange={unitId => setRuleForm(f => ({ ...f, responsibleOrgUnitId: unitId ?? 0 }))}
                  />
                </div>
                <div className="col-md-2">
                  <label className="form-label">{t('governance.matrix.form.description')}</label>
                  <input
                    type="text"
                    className="form-control"
                    placeholder={t('governance.matrix.form.descriptionPlaceholder')}
                    value={ruleForm.description ?? ''}
                    onChange={e => setRuleForm(f => ({ ...f, description: e.target.value || null }))}
                  />
                </div>
              </div>
              <div className="mt-3 d-flex gap-2">
                <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                  {busy ? t('governance.matrix.saving') : t('governance.matrix.saveRule')}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowRuleForm(false)}>
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <QueryState
        isLoading={rulesQuery.isLoading}
        isError={rulesQuery.isError}
        error={rulesQuery.error}
        onRetry={() => rulesQuery.refetch()}
        isEmpty={rules.length === 0}
        empty={<p className="text-muted text-center py-4 mb-0">{t('governance.matrix.noRules')}</p>}
      >
        <div className="table-responsive">
          <table className="table table-hover">
            <thead>
              <tr>
                <th>{t('governance.matrix.columns.subjectType')}</th>
                <th>{t('governance.matrix.columns.subject')}</th>
                <th>{t('governance.matrix.columns.permission')}</th>
                <th>{t('governance.matrix.columns.responsibleOrgUnit')}</th>
                <th>{t('governance.matrix.columns.description')}</th>
                <th>{t('governance.matrix.columns.status')}</th>
                {canManage && <th>{t('governance.matrix.columns.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {rules.map(rule => (
                <tr key={rule.id}>
                  <td><span className="badge bg-secondary">{t(SUBJECT_TYPE_LABEL_KEYS[rule.subjectType])}</span></td>
                  <td>{rule.subjectId === null ? <em className="text-muted">{t('common.emptyValue')}</em> : nameOf(rule.subjectType, rule.subjectId)}</td>
                  <td><code>{rule.permissionCode}</code></td>
                  <td>{nameOf('org_unit', rule.responsibleOrgUnitId)}</td>
                  <td>{rule.description ?? <em className="text-muted">{t('common.emptyValue')}</em>}</td>
                  <td>
                    <span className={`badge ${rule.isActive ? 'bg-success' : 'bg-secondary'}`}>
                      {rule.isActive ? t('governance.matrix.status.active') : t('governance.matrix.status.inactive')}
                    </span>
                  </td>
                  {canManage && (
                    <td>
                      <button
                        className="btn btn-sm btn-outline-secondary me-1"
                        onClick={() => handleToggleRule(rule)}
                        disabled={busy}
                        title={rule.isActive ? t('governance.matrix.deactivate') : t('governance.matrix.activate')}
                      >
                        <i className={`bi ${rule.isActive ? 'bi-toggle-on' : 'bi-toggle-off'}`} />
                      </button>
                      <button
                        className="btn btn-sm btn-outline-danger"
                        onClick={() => handleDeleteRule(rule.id)}
                        disabled={busy}
                        title={t('common.delete')}
                      >
                        <i className="bi bi-trash" />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </QueryState>
    </div>
  );
};

export default ResponsibilityMatrix;
