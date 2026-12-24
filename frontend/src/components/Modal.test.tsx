/**
 * Modal — name, first focus and closing. The browser's part, keeping the focus
 * inside and returning it, is in e2e/modal-dialogs.spec.ts.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ConfirmModal from './ConfirmModal';
import Modal from './Modal';

const onClose = jest.fn();
beforeEach(() => onClose.mockClear());

const renderModal = (busy = false) =>
  render(
    <Modal title="Edit ward" onClose={onClose} busy={busy}>
      <div className="modal-body">
        <input aria-label="Name" />
      </div>
    </Modal>
  );

it('is a dialog named by its title, with the focus on its first field', () => {
  renderModal();
  expect(screen.getByRole('dialog', { name: 'Edit ward' })).toBeInTheDocument();
  expect(screen.getByLabelText('Name')).toHaveFocus();
});

it('closes on Escape and on its close button', async () => {
  renderModal();
  await userEvent.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalledTimes(2);
});

it('cannot be closed while it is busy', async () => {
  renderModal(true);
  await userEvent.keyboard('{Escape}');
  expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
  expect(onClose).not.toHaveBeenCalled();
});

it('leaves the hiding to its owner when the browser asks to cancel', () => {
  renderModal();
  const dialog = screen.getByRole('dialog');
  const cancel = createEvent('cancel', dialog, { cancelable: true });
  fireEvent(dialog, cancel);
  expect(cancel.defaultPrevented).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('opens a confirmation on Cancel, so Enter confirms nothing', async () => {
  const onConfirm = jest.fn();
  render(<ConfirmModal show title="Delete ward" message="This cannot be undone." onConfirm={onConfirm} onCancel={onClose} />);
  expect(screen.getByRole('dialog', { name: 'Delete ward' })).toHaveAccessibleDescription('This cannot be undone.');
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(onConfirm).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
});
