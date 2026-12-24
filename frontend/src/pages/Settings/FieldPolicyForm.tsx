/**
 * FieldPolicyForm — the rule editor for one governable field. See
 * FieldPolicySection.tsx.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { ALWAYS_REQUIRED, type Draft } from './fieldPolicyDraft';

interface Props {
  editing: Draft;
  permissionCodes: string[];
  saving: boolean;
  onChange: (draft: Draft) => void;
  onSubmit: (event: React.FormEvent) => void;
  onCancel: () => void;
}

const PATTERN_EXAMPLE = '^[A-Z]{2}\\d{4}$';

const FieldPolicyForm: React.FC<Props> = ({ editing, permissionCodes, saving, onChange, onSubmit, onCancel }) => {
  const { t } = useTranslation();
  return (
    <form className="border rounded p-3 mt-3" onSubmit={onSubmit}>
      <h6 className="mb-3">
        {t('settings.fields.ruleFor', { field: editing.fieldKey })}
      </h6>

      <div className="row g-3">
        <div className="col-md-4">
          <div className="form-check">
            <input
              id="policy-required"
              className="form-check-input"
              type="checkbox"
              checked={ALWAYS_REQUIRED.has(editing.fieldKey) || editing.isRequired}
              disabled={ALWAYS_REQUIRED.has(editing.fieldKey)}
              onChange={(e) => onChange({ ...editing, isRequired: e.target.checked })}
            />
            <label className="form-check-label" htmlFor="policy-required">
              {t('settings.fields.required')}
            </label>
          </div>
          {ALWAYS_REQUIRED.has(editing.fieldKey) && (
            <div className="form-text">
              {t('settings.fields.alwaysRequiredHelp')}
            </div>
          )}
        </div>

        <div className="col-md-8">
          <label className="form-label" htmlFor="policy-edit-permission">
            {t('settings.fields.changingNeeds')}
          </label>
          <select
            id="policy-edit-permission"
            className="form-select"
            value={editing.editPermission}
            onChange={(e) => onChange({ ...editing, editPermission: e.target.value })}
          >
            <option value="">{t('settings.fields.noPermission')}</option>
            {/* A stored code that no longer exists must stay visible, or it would read as no restriction. */}
            {Array.from(new Set([...permissionCodes, editing.editPermission])).filter(Boolean).map((code) => (
              <option key={code} value={code}>{code}</option>
            ))}
          </select>
        </div>

        <div className="col-md-3">
          <label className="form-label" htmlFor="policy-min-length">
            {t('settings.fields.minLength')}
          </label>
          <input
            id="policy-min-length"
            type="number"
            min={0}
            className="form-control"
            value={editing.minLength}
            onChange={(e) => onChange({ ...editing, minLength: e.target.value })}
          />
        </div>
        <div className="col-md-3">
          <label className="form-label" htmlFor="policy-max-length">
            {t('settings.fields.maxLength')}
          </label>
          <input
            id="policy-max-length"
            type="number"
            min={1}
            className="form-control"
            value={editing.maxLength}
            onChange={(e) => onChange({ ...editing, maxLength: e.target.value })}
          />
        </div>
        <div className="col-md-3">
          <label className="form-label" htmlFor="policy-min-value">
            {t('settings.fields.minValue')}
          </label>
          <input
            id="policy-min-value"
            type="number"
            className="form-control"
            value={editing.minValue}
            onChange={(e) => onChange({ ...editing, minValue: e.target.value })}
          />
        </div>
        <div className="col-md-3">
          <label className="form-label" htmlFor="policy-max-value">
            {t('settings.fields.maxValue')}
          </label>
          <input
            id="policy-max-value"
            type="number"
            className="form-control"
            value={editing.maxValue}
            onChange={(e) => onChange({ ...editing, maxValue: e.target.value })}
          />
        </div>

        <div className="col-md-6">
          <label className="form-label" htmlFor="policy-pattern">
            {t('settings.fields.pattern')}
          </label>
          <input
            id="policy-pattern"
            className="form-control font-monospace"
            maxLength={200}
            placeholder={PATTERN_EXAMPLE}
            value={editing.pattern}
            onChange={(e) => onChange({ ...editing, pattern: e.target.value })}
          />
          <div className="form-text">
            {t('settings.fields.patternHelp')}
          </div>
        </div>

        <div className="col-md-6">
          <label className="form-label" htmlFor="policy-allowed">
            {t('settings.fields.allowed')}
          </label>
          <input
            id="policy-allowed"
            className="form-control"
            placeholder={t('settings.fields.allowedExample')}
            value={editing.allowedValues}
            onChange={(e) => onChange({ ...editing, allowedValues: e.target.value })}
          />
          <div className="form-text">{t('settings.fields.allowedHelp')}</div>
        </div>

        <div className="col-12">
          <label className="form-label" htmlFor="policy-help">
            {t('settings.fields.helpText')}
          </label>
          <input
            id="policy-help"
            className="form-control"
            maxLength={255}
            placeholder={t('settings.fields.helpTextExample')}
            value={editing.helpText}
            onChange={(e) => onChange({ ...editing, helpText: e.target.value })}
          />
          <div className="form-text">
            {t('settings.fields.helpTextHelp')}
          </div>
        </div>
      </div>

      <div className="mt-3 d-flex gap-2">
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? t('common.saving') : t('settings.fields.saveRule')}
        </button>
        <button type="button" className="btn btn-link" onClick={onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
};

export default FieldPolicyForm;
