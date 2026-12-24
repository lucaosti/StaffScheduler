/**
 * FieldPolicyTable — the list of governable core fields, each with its
 * current rule summary and edit/remove actions. See FieldPolicySection.tsx.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { FieldPolicy } from '../../services/fieldPolicyService';
import { ALWAYS_REQUIRED } from './fieldPolicyDraft';

interface Props {
  fields: string[];
  byKey: Map<string, FieldPolicy>;
  onEdit: (fieldKey: string) => void;
  onDelete: (fieldKey: string) => void;
}

const FieldPolicyTable: React.FC<Props> = ({ fields, byKey, onEdit, onDelete }) => {
  const { t } = useTranslation();
  return (
    <div className="table-responsive">
      <table className="table table-sm align-middle">
        <thead>
          <tr>
            <th scope="col">{t('settings.fields.field')}</th>
            <th scope="col">{t('settings.fields.required')}</th>
            <th scope="col">{t('settings.fields.rule')}</th>
            <th scope="col">{t('settings.fields.messageShown')}</th>
            <th scope="col"></th>
          </tr>
        </thead>
        <tbody>
          {fields.map((field) => {
            const policy = byKey.get(field);
            const alwaysRequired = ALWAYS_REQUIRED.has(field);
            return (
              <tr key={field}>
                <td className="fw-semibold">{field}</td>
                <td>
                  {alwaysRequired ? (
                    <span
                      className="badge bg-secondary"
                      title={t('settings.fields.alwaysRequired')}
                    >
                      {t('settings.fields.always')}
                    </span>
                  ) : policy?.isRequired ? (
                    <span className="badge bg-primary">{t('settings.fields.yes')}</span>
                  ) : (
                    <span className="text-muted">{t('settings.fields.no')}</span>
                  )}
                </td>
                <td className="small text-muted">
                  {policy
                    ? [
                        policy.minLength !== null && t('settings.fields.minChars', { value: policy.minLength }),
                        policy.maxLength !== null && t('settings.fields.maxChars', { value: policy.maxLength }),
                        policy.minValue !== null && t('settings.fields.min', { value: policy.minValue }),
                        policy.maxValue !== null && t('settings.fields.max', { value: policy.maxValue }),
                        policy.pattern && t('settings.fields.patternIs', { value: policy.pattern }),
                        policy.allowedValues && t('settings.fields.oneOf', { value: policy.allowedValues.join(', ') }),
                        policy.editPermission && t('settings.fields.editNeeds', { value: policy.editPermission }),
                      ]
                        .filter(Boolean)
                        .join(' · ') || t('settings.fields.noRule')
                    : t('settings.fields.noRule')}
                </td>
                <td className="small">
                  {policy?.helpText ?? <span className="text-muted">{t('settings.fields.generatedWording')}</span>}
                </td>
                <td className="text-end">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary me-2"
                    onClick={() => onEdit(field)}
                  >
                    {policy ? t('common.edit') : t('settings.fields.addRule')}
                  </button>
                  {policy && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-danger"
                      onClick={() => onDelete(field)}
                    >
                      {t('common.remove')}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

export default FieldPolicyTable;
