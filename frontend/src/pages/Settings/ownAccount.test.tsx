/**
 * What a person changes about themselves in Settings: password, name and phone.
 * Bodies are checked against the shared schemas the server validates with.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { passwordChangeBody, updateUserBody } from '@staff-scheduler/shared';
import { render } from '../../test-utils/renderWithClient';
import { ApiError } from '../../services/apiUtils';
import type { User } from '../../types';
import AccountSection from './AccountSection';
import ChangePasswordSection from './ChangePasswordSection';

const changePassword = jest.fn();
jest.mock('../../services/authService', () => ({ changePassword: (body: unknown) => changePassword(body) }));

const updateUserAccount = jest.fn();
jest.mock('../../services/userAccountService', () => ({
  updateUserAccount: (...args: unknown[]) => updateUserAccount(...args),
}));

const refreshUser = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ refreshUser }) }));

beforeEach(() => {
  changePassword.mockReset().mockResolvedValue(undefined);
  updateUserAccount.mockReset().mockResolvedValue({ success: true, data: {} });
  refreshUser.mockReset().mockResolvedValue(undefined);
});

describe('<ChangePasswordSection />', () => {
  const fill = async (current: string, next: string, confirmation = next) => {
    if (current) await userEvent.type(screen.getByLabelText('Current password'), current);
    await userEvent.type(screen.getByLabelText('New password'), next);
    await userEvent.type(screen.getByLabelText('Repeat the password'), confirmation);
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
  };

  it('sends both passwords, confirms and empties the form', async () => {
    render(<ChangePasswordSection />);
    await fill('old-secret', 'correct-horse');

    expect(await screen.findByText('Your password is changed.')).toBeInTheDocument();
    const body = changePassword.mock.calls[0][0];
    expect(passwordChangeBody.parse(body)).toEqual(body);
    expect(body).toEqual({ currentPassword: 'old-secret', newPassword: 'correct-horse' });
    expect(screen.getByLabelText('Current password')).toHaveValue('');
  });

  it.each([
    ['without the current password', '', 'correct-horse', 'correct-horse', 'Enter your current password.'],
    ['with a short new one', 'old-secret', 'short', 'short', 'At least 8 characters.'],
    ['when the repeat differs', 'old-secret', 'correct-horse', 'correct-house', 'The passwords do not match.'],
  ])('sends nothing %s', async (_why, current, next, confirmation, message) => {
    render(<ChangePasswordSection />);
    await fill(current, next, confirmation);
    await waitFor(() => expect(screen.getByText(message)).toHaveClass('invalid-feedback'));
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('says why the server refused, and keeps what was typed', async () => {
    changePassword.mockRejectedValue(new ApiError('The current password is not correct', 400, 'VALIDATION_ERROR'));
    render(<ChangePasswordSection />);
    await fill('wrong-secret', 'correct-horse');
    expect(await screen.findByRole('alert')).toHaveTextContent('The current password is not correct');
    expect(screen.getByLabelText('New password')).toHaveValue('correct-horse');
  });
});

describe('<AccountSection />', () => {
  const user = { id: 3, email: 'ada@example.com', firstName: 'Ada', lastName: 'Byron', phone: '123', isActive: true } as User;

  it('saves the name and phone, clearing an emptied number, and refreshes the session', async () => {
    render(<AccountSection user={user} />);
    await userEvent.clear(screen.getByLabelText('Last name'));
    await userEvent.type(screen.getByLabelText('Last name'), 'Lovelace');
    await userEvent.clear(screen.getByLabelText('Phone'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Your details are saved.')).toBeInTheDocument();
    const [id, body] = updateUserAccount.mock.calls[0];
    expect(id).toBe(3);
    expect(updateUserBody.parse(body)).toEqual(body);
    expect(body).toEqual({ firstName: 'Ada', lastName: 'Lovelace', phone: null });
    expect(refreshUser).toHaveBeenCalled();
  });

  it('requires a name', async () => {
    render(<AccountSection user={user} />);
    await userEvent.clear(screen.getByLabelText('First name'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter a first name of at most 100 characters.')).toBeInTheDocument();
    expect(updateUserAccount).not.toHaveBeenCalled();
  });

  it('shows a refusal', async () => {
    updateUserAccount.mockRejectedValue(new ApiError('Not allowed', 403, 'FORBIDDEN'));
    render(<AccountSection user={user} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed');
    expect(refreshUser).not.toHaveBeenCalled();
  });
});
