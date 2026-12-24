/**
 * Modal — the one dialog frame. Its title is its name; the browser's own modal
 * `<dialog>` makes the page behind inert and returns the focus on close.
 * It needs iOS 15.4, the deployment target of the app in mobile/.
 *
 * Children are the `modal-body` and `modal-footer`, in a form or not.
 *
 * @author Luca Ostinelli
 */

import React, { useId, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

interface Props {
  title: React.ReactNode;
  onClose: () => void;
  /** While something is being saved the dialog cannot be closed. */
  busy?: boolean;
  /** Bootstrap's options of `.modal-dialog`, such as `modal-lg`. */
  dialogClassName?: string;
  /** Id of the text to announce with the title. */
  describedBy?: string;
  children: React.ReactNode;
}

/** The first field, else Cancel; a dialog with neither opens on its close button. */
const FIRST_FOCUS = '.modal-body input, .modal-body select, .modal-body textarea, .modal-footer .btn-secondary';

const Modal: React.FC<Props> = ({ title, onClose, busy = false, dialogClassName = '', describedBy, children }) => {
  const { t } = useTranslation();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>(FIRST_FOCUS)?.focus();
    // Removing an open dialog would not return the focus; closing it does.
    return () => dialog.close();
  }, []);

  // The owner decides when the dialog goes, so the browser must not hide it.
  const dismiss = (event: React.SyntheticEvent) => {
    event.preventDefault();
    if (!busy) onClose();
  };

  // `cancel` alone is not enough: a second Escape closes a dialog that prevented the first.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') dismiss(event);
  };

  // The dim scrim is the dialog's own background: a `.modal-backdrop` child sat
  // above the content and swallowed every click (#941).
  return (
    <dialog
      ref={ref}
      className="modal d-block border-0 p-0 mw-100 mh-100 text-body text-start"
      aria-labelledby={titleId}
      aria-describedby={describedBy}
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onKeyDown={onKeyDown}
      onCancel={dismiss}
    >
      <div className={`modal-dialog ${dialogClassName}`}>
        <div className="modal-content">
          <div className="modal-header">
            <h2 className="modal-title h5" id={titleId}>{title}</h2>
            <button
              type="button"
              className="btn-close"
              aria-label={t('common.close')}
              disabled={busy}
              onClick={onClose}
            />
          </div>
          {children}
        </div>
      </div>
    </dialog>
  );
};

export default Modal;
