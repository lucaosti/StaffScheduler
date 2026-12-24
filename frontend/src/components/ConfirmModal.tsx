/**
 * ConfirmModal component.
 *
 * Confirms a destructive or irreversible action before proceeding. It opens
 * with the focus on Cancel, so Enter alone never confirms.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import Modal from './Modal';

interface Props {
  show: boolean;
  title: string;
  message: string;
  onConfirm: () => void;
  onCancel: () => void;
  confirmLabel?: string;
  cancelLabel?: string;
}

const ConfirmModal: React.FC<Props> = ({
  show,
  title,
  message,
  onConfirm,
  onCancel,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
}) => {
  const messageId = useId();
  if (!show) return null;

  return (
    <Modal title={title} onClose={onCancel} describedBy={messageId}>
      <div className="modal-body">
        <p className="mb-0" id={messageId}>{message}</p>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          {cancelLabel}
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
};

export default ConfirmModal;
