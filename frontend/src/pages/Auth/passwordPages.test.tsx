/**
 * The two public password pages, up to the request they send. Bodies are
 * checked against the shared schema the server validates with.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { passwordResetConfirmBody, passwordResetRequestBody } from '@staff-scheduler/shared';
import { render } from '../../test-utils/renderWithClient';
import ForgotPassword from './ForgotPassword';
import SetPassword from './SetPassword';
import { ApiError } from '../../services/apiUtils';

const requestPasswordReset = jest.fn();
const setPasswordWithToken = jest.fn();
jest.mock('../../services/authService', () => ({
  requestPasswordReset: (body: unknown) => requestPasswordReset(body),
  setPasswordWithToken: (body: unknown) => setPasswordWithToken(body),
}));

const getSystemInfo = jest.fn();
jest.mock('../../services/systemService', () => ({ getSystemInfo: () => getSystemInfo() }));

const Address = () => <output>{useLocation().pathname + useLocation().hash}</output>;

const open = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Address />
      <Routes>
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/set-password" element={<SetPassword />} />
      </Routes>
    </MemoryRouter>
  );

beforeEach(() => {
  requestPasswordReset.mockReset().mockResolvedValue({ success: true, data: null });
  setPasswordWithToken.mockReset().mockResolvedValue({ success: true, data: null });
  getSystemInfo.mockReset().mockResolvedValue({ success: true, data: { mode: 'production', passwordResetAvailable: true } });
});

describe('<ForgotPassword />', () => {
  it('sends the address and confirms without saying whether it has an account', async () => {
    open('/forgot-password');
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send reset link' }));

    expect(await screen.findByText(/if an active account uses this address/i)).toBeInTheDocument();
    const body = requestPasswordReset.mock.calls[0][0];
    expect(passwordResetRequestBody.parse(body)).toEqual(body);
    expect(body).toEqual({ email: 'ada@example.com' });
  });

  it('refuses a malformed address without asking the server', async () => {
    open('/forgot-password');
    await userEvent.type(screen.getByLabelText('Email'), 'ada');
    await userEvent.click(screen.getByRole('button', { name: 'Send reset link' }));

    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(requestPasswordReset).not.toHaveBeenCalled();
  });

  it('shows a refused request instead of a confirmation', async () => {
    requestPasswordReset.mockRejectedValue(new ApiError('Too many attempts', 429, 'TOO_MANY_REQUESTS'));
    open('/forgot-password');
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send reset link' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts');
    expect(screen.queryByText(/if an active account/i)).not.toBeInTheDocument();
  });

  it('offers no form on a system that cannot send the email', async () => {
    getSystemInfo.mockResolvedValue({ success: true, data: { mode: 'production', passwordResetAvailable: false } });
    open('/forgot-password');
    expect(await screen.findByText(/does not send email/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument();
  });
});

describe('<SetPassword />', () => {
  const fill = async (password: string, confirmation: string) => {
    await userEvent.type(screen.getByLabelText('New password'), password);
    await userEvent.type(screen.getByLabelText('Repeat the password'), confirmation);
    await userEvent.click(screen.getByRole('button', { name: 'Set password' }));
  };

  it('takes the token out of the address bar and sends it with the password', async () => {
    open('/set-password#token=abc123');
    await waitFor(() => expect(screen.getByText('/set-password')).toBeInTheDocument());
    await fill('correct-horse', 'correct-horse');

    expect(await screen.findByText(/your password is set/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign In' })).toHaveAttribute('href', '/login');
    const body = setPasswordWithToken.mock.calls[0][0];
    expect(passwordResetConfirmBody.parse(body)).toEqual(body);
    expect(body).toEqual({ token: 'abc123', password: 'correct-horse' });
  });

  it.each([
    ['differ', 'correct-horse', 'correct-house', 'The passwords do not match.'],
    ['are too short', 'short', 'short', 'At least 8 characters.'],
  ])('sends nothing when the passwords %s', async (_why, password, confirmation, message) => {
    open('/set-password#token=abc123');
    await fill(password, confirmation);
    await waitFor(() => expect(screen.getByText(message)).toHaveClass('invalid-feedback'));
    expect(setPasswordWithToken).not.toHaveBeenCalled();
  });

  it('offers a new link when the server refuses this one', async () => {
    setPasswordWithToken.mockRejectedValue(new ApiError('This link is invalid or has expired', 400, 'VALIDATION_ERROR'));
    open('/set-password#token=used');
    await fill('correct-horse', 'correct-horse');

    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid, expired or already used/i);
    expect(screen.getByRole('link', { name: 'Ask for a new link' })).toHaveAttribute('href', '/forgot-password');
  });

  it('keeps the form after a failure that is not about the link', async () => {
    setPasswordWithToken.mockRejectedValue(new ApiError('Too many attempts', 429, 'TOO_MANY_REQUESTS'));
    open('/set-password#token=abc123');
    await fill('correct-horse', 'correct-horse');

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts');
    expect(screen.getByLabelText('New password')).toBeInTheDocument();
  });

  it('treats a link without a token as invalid', () => {
    open('/set-password');
    expect(screen.getByRole('alert')).toHaveTextContent(/invalid, expired or already used/i);
  });
});
