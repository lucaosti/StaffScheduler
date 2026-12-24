/**
 * DecisionButtons — Approve and Reject for one step of a request, each asking
 * for an optional note first. Rendered only where the server says the step is
 * the caller's to decide.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePendingApprovalMutations } from '../hooks/usePendingApprovals';
import DecisionModal, { type DecisionMode } from './DecisionModal';

interface Props {
  pendingApprovalId: number;
  /** What is decided, named on the buttons and in the dialog. */
  subject: string;
  /** Receives the server's answer: the decided request. */
  onDecided?: (response: unknown) => void;
}

const DecisionButtons: React.FC<Props> = ({ pendingApprovalId, subject, onDecided }) => {
  const { t } = useTranslation();
  const mutations = usePendingApprovalMutations();
  const [mode, setMode] = useState<DecisionMode | null>(null);

  const label = (action: DecisionMode) => t('approvals.decisionLabel', { action: t(`approvals.${action}`), subject });

  const decide = async (note: string) => {
    const response = await mutations[mode!].mutateAsync({ id: pendingApprovalId, note: note || undefined });
    onDecided?.(response);
    setMode(null);
  };

  return (
    <>
      <div className="d-flex flex-wrap justify-content-end gap-2">
        <button
          type="button"
          className="btn btn-sm btn-outline-success"
          onClick={() => setMode('approve')}
          aria-label={label('approve')}
        >
          {t('approvals.approve')}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-outline-danger"
          onClick={() => setMode('reject')}
          aria-label={label('reject')}
        >
          {t('approvals.reject')}
        </button>
      </div>
      {mode && (
        <DecisionModal
          title={label(mode)}
          mode={mode}
          deciding={mutations[mode].isPending}
          onClose={() => setMode(null)}
          onConfirm={decide}
        />
      )}
    </>
  );
};

export default DecisionButtons;
