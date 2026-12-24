/**
 * DecisionModal — approve/reject a pending approval with an optional note.
 * See DecisionButtons.tsx.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ButtonSpinner from './ButtonSpinner';
import Modal from './Modal';

export type DecisionMode = 'approve' | 'reject';

interface Props {
  title: string;
  mode: DecisionMode;
  deciding: boolean;
  onClose: () => void;
  onConfirm: (note: string) => Promise<void>;
}

const DecisionModal: React.FC<Props> = ({ title, mode, deciding, onClose, onConfirm }) => {
  const { t } = useTranslation();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = async () => {
    setError(null);
    try {
      await onConfirm(note);
    } catch (e) {
      setError((e as Error).message ?? t('approvals.actionFailed'));
    }
  };

  return (
    <Modal title={title} onClose={onClose} busy={deciding}>
      <div className="modal-body">
        {error && (
          <div className="alert alert-danger py-2 small" role="alert">{error}</div>
        )}
        <div className="mb-3">
          <label htmlFor="decisionNote" className="form-label">
            {t('approvals.note')} <span className="text-muted small">{t('approvals.optional')}</span>
          </label>
          <textarea
            id="decisionNote"
            className="form-control"
            rows={3}
            placeholder={t('approvals.notePlaceholder')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={deciding}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={`btn ${mode === 'approve' ? 'btn-success' : 'btn-danger'}`}
          onClick={() => void handleConfirm()}
          disabled={deciding}
          aria-label={mode === 'approve' ? t('approvals.confirmApproveAriaLabel') : t('approvals.confirmRejectAriaLabel')}
        >
          {deciding ? (
            <><ButtonSpinner />{t('approvals.saving')}</>
          ) : (
            mode === 'approve' ? t('approvals.approve') : t('approvals.reject')
          )}
        </button>
      </div>
    </Modal>
  );
};

export default DecisionModal;
