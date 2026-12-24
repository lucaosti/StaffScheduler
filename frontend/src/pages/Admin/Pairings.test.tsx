/**
 * Pairing rules page, down to the calls it makes to the API.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import Pairings from './Pairings';

const get = jest.fn();
const post = jest.fn();
const put = jest.fn();
const remove = jest.fn();
jest.mock('../../api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    put: (...a: unknown[]) => put(...a),
    delete: (...a: unknown[]) => remove(...a),
  },
}));

const ok = (data?: unknown) => Promise.resolve({ success: true, data });

const people = [
  { id: 1, firstName: 'Ada', lastName: 'Rossi', isActive: true },
  { id: 2, firstName: 'Ben', lastName: 'Bianchi', isActive: true },
];
const rule = {
  id: 7,
  userId: 1,
  userName: 'Ada Rossi',
  otherUserId: 2,
  otherUserName: 'Ben Bianchi',
  kind: 'requires',
  reason: 'Trainee',
};

let rules: unknown[];

beforeEach(() => {
  rules = [rule];
  get.mockReset().mockImplementation((path: string) => ok(path === '/employees' ? people : rules));
  post.mockReset().mockImplementation(() => ok(rule));
  put.mockReset().mockImplementation(() => ok(rule));
  remove.mockReset().mockImplementation(() => ok());
});

const openForm = async () => {
  render(<Pairings />);
  await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findAllByRole('option', { name: 'Ada Rossi' });
  return dialog;
};

describe('Pairings', () => {
  it('names both people and says where the rules hold and where they do not', async () => {
    render(<Pairings />);

    expect(await screen.findByText('Ada Rossi works only with Ben Bianchi')).toBeInTheDocument();
    expect(screen.getByText('Trainee')).toBeInTheDocument();
    expect(screen.getByText(/hard rules/)).toBeInTheDocument();
    expect(screen.getByText(/by hand and shift swaps are not checked/)).toBeInTheDocument();
  });

  it('shows the empty state without rules', async () => {
    rules = [];
    render(<Pairings />);
    expect(await screen.findByText('No pairing rules yet')).toBeInTheDocument();
  });

  it('adds a rule between two people chosen by name', async () => {
    const dialog = await openForm();
    await userEvent.selectOptions(dialog.getByLabelText('First person'), 'Ada Rossi');
    // Nobody is paired with themselves.
    expect(
      within(dialog.getByLabelText('Second person')).queryByRole('option', { name: 'Ada Rossi' })
    ).not.toBeInTheDocument();
    await userEvent.click(dialog.getByLabelText('Keep apart'));
    await userEvent.selectOptions(dialog.getByLabelText('Second person'), 'Ben Bianchi');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/employee-pairings', {
        userId: 1,
        otherUserId: 2,
        kind: 'apart',
        reason: null,
      })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('asks for the people and the kind instead of guessing them', async () => {
    const dialog = await openForm();
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await dialog.findByText('Choose what the rule does')).toBeInTheDocument();
    expect(dialog.getByLabelText('First person')).toHaveClass('is-invalid');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps the form open and shows why the server refused', async () => {
    post.mockImplementation(() => Promise.reject(new Error('This pairing rule already exists')));
    const dialog = await openForm();
    await userEvent.selectOptions(dialog.getByLabelText('First person'), 'Ada Rossi');
    await userEvent.click(dialog.getByLabelText('Keep apart'));
    await userEvent.selectOptions(dialog.getByLabelText('Second person'), 'Ben Bianchi');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await dialog.findByText('This pairing rule already exists')).toBeInTheDocument();
  });

  it('clears the reason of a rule', async () => {
    render(<Pairings />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit reason' }));
    const dialog = within(screen.getByRole('dialog'));
    await userEvent.clear(dialog.getByLabelText('Reason'));
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith('/employee-pairings/{id}', { reason: null }, { params: { id: 7 } })
    );
  });

  it('deletes a rule only after the confirmation', async () => {
    render(<Pairings />);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(remove).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(remove).toHaveBeenCalledWith('/employee-pairings/{id}', { params: { id: 7 } }));
  });
});
