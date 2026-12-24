/**
 * FormModal — the dialog around a form that saves something: title, fields,
 * Cancel and Save, and the reason a save was refused.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import ButtonSpinner from './ButtonSpinner';
import ErrorAlert from './ErrorAlert';
import Modal from './Modal';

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
  return (
    <Modal title={title} onClose={onClose} busy={isSaving}>
      <form noValidate onSubmit={onSubmit}>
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
    </Modal>
  );
};

export default FormModal;
