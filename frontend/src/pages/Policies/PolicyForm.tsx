/**
 * PolicyForm — creates a policy. It validates with the schema the server uses,
 * so every value it can send is one the policy applies.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createPolicyBody, policyKeysFor, type PolicyKey } from '@staff-scheduler/shared';
import type { CreatePolicyInput, PolicyScope } from '../../services/policyService';
import ErrorAlert from '../../components/ErrorAlert';
import OrgUnitSelect from '../../components/OrgUnitSelect';
import { useSchedulePageData } from '../../hooks/useSchedulePage';
import { useShiftTemplatesQuery } from '../../hooks/useShiftTemplates';
import { useSkillsQuery } from '../../hooks/useSkills';

// Kept as identifiers (not JSX literals) so the option `value`s stay the raw
// enum the backend expects while the visible label goes through `t()`.
const SCOPE_LABEL_KEYS: Record<PolicyScope, string> = {
  global: 'policies.list.scopes.global',
  org_unit: 'policies.list.scopes.orgUnit',
  schedule: 'policies.list.scopes.schedule',
  shift_template: 'policies.list.scopes.shiftTemplate',
};

/** The number each working-time policy takes, and its unit. */
const NUMBER_FIELDS: Partial<Record<PolicyKey, 'hours' | 'days'>> = {
  min_rest_hours: 'hours',
  max_hours_week: 'hours',
  max_consecutive_days: 'days',
};

const EMPTY: Partial<CreatePolicyInput> = {
  scopeType: 'global',
  scopeId: null,
  policyKey: undefined,
  policyValue: {},
  description: '',
};

interface TargetProps {
  value: number | undefined;
  onChange: (id: number | undefined) => void;
}

interface NameSelectProps extends TargetProps {
  label: string;
  options: Array<{ id: string | number; name: string }> | undefined;
  error: unknown;
}

const NameSelect: React.FC<NameSelectProps> = ({ label, options, error, value, onChange }) => {
  const { t } = useTranslation();
  const id = useId();
  if (error) return <ErrorAlert error={error} />;
  return (
    <>
      <label className="form-label" htmlFor={id}>{label}</label>
      <select
        id={id}
        className="form-select"
        value={value ?? ''}
        onChange={(e) => onChange(Number(e.target.value) || undefined)}
        required
      >
        <option value="">{t('policies.list.form.choose')}</option>
        {(options ?? []).map((option) => (
          <option key={option.id} value={option.id}>{option.name}</option>
        ))}
      </select>
    </>
  );
};

const ScheduleSelect: React.FC<TargetProps> = (props) => {
  const { t } = useTranslation();
  const { data, error } = useSchedulePageData().query;
  return <NameSelect label={t('policies.list.scopes.schedule')} options={data?.schedules} error={error} {...props} />;
};

const ShiftTemplateSelect: React.FC<TargetProps> = (props) => {
  const { t } = useTranslation();
  const { data, error } = useShiftTemplatesQuery();
  return <NameSelect label={t('policies.list.scopes.shiftTemplate')} options={data} error={error} {...props} />;
};

const TARGET_SELECTS: Partial<Record<PolicyScope, React.FC<TargetProps>>> = {
  org_unit: OrgUnitSelect,
  schedule: ScheduleSelect,
  shift_template: ShiftTemplateSelect,
};

const SkillsField: React.FC<{ onChange: (skillIds: number[]) => void }> = ({ onChange }) => {
  const { t } = useTranslation();
  const skills = useSkillsQuery({ activeOnly: 'true' });
  if (skills.isError) return <ErrorAlert error={skills.error} />;
  return (
    <select
      multiple
      required
      className="form-select"
      aria-label={t('shifts.skills.title')}
      onChange={(e) => onChange(Array.from(e.target.selectedOptions, (option) => Number(option.value)))}
    >
      {(skills.data ?? []).map((skill) => (
        <option key={skill.id} value={skill.id}>{skill.name}</option>
      ))}
    </select>
  );
};

interface Props {
  busy: boolean;
  /** Says whether the policy was saved: a refused one stays in the form. */
  onCreate: (input: CreatePolicyInput) => Promise<boolean>;
}

const PolicyForm: React.FC<Props> = ({ busy, onCreate }) => {
  const { t } = useTranslation();
  const { register, handleSubmit, reset, resetField, setValue, getValues, getFieldState, control, formState } =
    useForm<CreatePolicyInput>({ resolver: zodResolver(createPolicyBody), defaultValues: EMPTY });
  const scopeType = useWatch({ control, name: 'scopeType' });
  const scopeId = useWatch({ control, name: 'scopeId' });
  const policyKey = useWatch({ control, name: 'policyKey' });
  const TargetSelect = TARGET_SELECTS[scopeType];
  const numberField = NUMBER_FIELDS[policyKey];
  const numberError = numberField && getFieldState(`policyValue.${numberField}`, formState).error?.message;

  const onKeyChange = () => setValue('policyValue', {});
  const onScopeChange = () => {
    setValue('scopeId', null);
    if (!policyKeysFor(getValues('scopeType')).includes(getValues('policyKey'))) {
      resetField('policyKey');
      onKeyChange();
    }
  };

  return (
    <form
      className="row g-2 mb-3 align-items-end"
      onSubmit={handleSubmit(async (values) => {
        if (await onCreate(values)) reset();
      })}
    >
      <div className="col-md-2">
        <select
          className="form-select"
          aria-label={t('policies.list.columns.scope')}
          {...register('scopeType', { onChange: onScopeChange })}
        >
          {Object.entries(SCOPE_LABEL_KEYS).map(([scope, label]) => (
            <option key={scope} value={scope}>{t(label)}</option>
          ))}
        </select>
      </div>
      {TargetSelect && (
        <div className="col-md-3">
          <TargetSelect value={scopeId ?? undefined} onChange={(id) => setValue('scopeId', id ?? null)} />
        </div>
      )}
      <div className="col-md-3">
        <select
          className="form-select"
          aria-label={t('policies.list.columns.key')}
          required
          {...register('policyKey', { onChange: onKeyChange })}
        >
          <option value="">{t('policies.list.form.pickKey')}</option>
          {policyKeysFor(scopeType).map((key) => (
            <option key={key} value={key}>{t(`policies.keys.${key}`)}</option>
          ))}
        </select>
      </div>
      {/* Keyed by policy: a value typed for one policy is not kept for the next. */}
      <div className="col-md-3" key={policyKey}>
        {numberField && (
          <div className="input-group has-validation">
            <input
              type="number"
              step="any"
              className={`form-control ${numberError ? 'is-invalid' : ''}`}
              aria-label={t('policies.list.columns.value')}
              required
              {...register(`policyValue.${numberField}`, { valueAsNumber: true })}
            />
            <span className="input-group-text">{t(`policies.list.form.${numberField}`)}</span>
            {numberError && <div className="invalid-feedback">{numberError}</div>}
          </div>
        )}
        {policyKey === 'skill_required' && (
          <SkillsField onChange={(skillIds) => setValue('policyValue', { skillIds })} />
        )}
      </div>
      <div className="col-md-2">
        <input
          className="form-control"
          placeholder={t('policies.list.form.descriptionPlaceholder')}
          maxLength={2000}
          {...register('description')}
        />
      </div>
      <div className="col-md-1">
        <button className="btn btn-primary w-100" disabled={busy}>{t('policies.list.form.add')}</button>
      </div>
    </form>
  );
};

export default PolicyForm;
