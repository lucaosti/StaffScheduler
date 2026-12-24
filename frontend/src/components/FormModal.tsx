/**
 * FormModal — the dialog around a form that saves something: title, fields,
 * Cancel and Save, and the reason a save was refused.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import ButtonSpinner from './ButtonSpinner';
import ErrorAlert from './ErrorAlert';

interface Props {
  title: string;
  /** What the submit button says; "Save" by default. */
  submitLabel?: string;
  error: unknown;
  isSaving: boolean;
  canSubmit?: boolean;
  onSubmit: React.FormEventHandler;
  onClose: () => void;
  children: React.ReactNode;
}

const FormModal: React.FC<Props> = ({
  title,
  error,
  isSaving,
  submitLabel,
  canSubmit = true,
  onSubmit,
  onClose,
  children,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  return (
    <div
      className="modal show d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog">
        <form className="modal-content" noValidate onSubmit={onSubmit}>
          <div className="modal-header">
            <h5 className="modal-title" id={titleId}>{title}</h5>
            <button
              type="button"
              className="btn-close"
              aria-label={t('common.close')}
              disabled={isSaving}
              onClick={onClose}
            />
          </div>
          <div className="modal-body">
            {error != null && <ErrorAlert error={error} />}
            {children}
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={isSaving || !canSubmit}>
              {isSaving && <ButtonSpinner />}
              {submitLabel ?? t('common.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default FormModal;
