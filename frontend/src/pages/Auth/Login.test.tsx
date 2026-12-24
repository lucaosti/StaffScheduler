/**
 * Login page RTL test (T020).
 *
 * Mocks the AuthContext and react-router so the page renders standalone,
 * then drives the form via userEvent and asserts on the login() mock.
 */

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';

// Hoisting-safe mocks: jest.mock factories can only reference variables
// whose names start with 'mock'. Define them before importing the unit
// under test so the mocks are in place.
const mockNavigate = jest.fn();
const mockLogin = jest.fn();
let mockSearch = '';
const mockRequestLoginChallenge = jest.fn();

jest.mock('react-router', () => ({
  Link: ({ to, children }: { to: string; children: string }) => <a href={to}>{children}</a>,
  useNavigate: () => mockNavigate,
  useLocation: () => ({ state: null, pathname: '/login', search: mockSearch }),
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ login: mockLogin }),
}));

jest.mock('../../services/twoFactorService', () => ({
  ...jest.requireActual('../../services/twoFactorService'),
  requestLoginChallenge: (...args: unknown[]) => mockRequestLoginChallenge(...args),
}));

const mockGetSystemInfo = jest.fn();
jest.mock('../../services/systemService', () => ({ getSystemInfo: () => mockGetSystemInfo() }));

const mockListSsoSignInOptions = jest.fn();
jest.mock('../../services/ssoProviderService', () => ({
  ...jest.requireActual('../../services/ssoProviderService'),
  listSsoSignInOptions: () => mockListSsoSignInOptions(),
}));

const mockIsNative = jest.fn();
jest.mock('../../services/mobileAuthStorage', () => ({
  ...jest.requireActual('../../services/mobileAuthStorage'),
  isNativePlatform: () => mockIsNative(),
}));

import Login from './Login';
import { API_BASE_URL, ApiError } from '../../services/apiUtils';

describe('<Login />', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
    mockSearch = '';
    mockLogin.mockReset();
    mockRequestLoginChallenge.mockReset();
    mockGetSystemInfo.mockReset().mockResolvedValue({ success: true, data: { passwordResetAvailable: false } });
    mockListSsoSignInOptions.mockReset().mockResolvedValue({ success: true, data: [] });
    mockIsNative.mockReset().mockReturnValue(false);
  });

  it('offers one button per single sign-on provider (#886)', async () => {
    mockListSsoSignInOptions.mockResolvedValue({ success: true, data: [{ id: 3, name: 'Contoso' }] });
    render(<Login />);
    expect(await screen.findByRole('link', { name: 'Sign in with Contoso' })).toHaveAttribute(
      'href',
      `${API_BASE_URL}/auth/sso/3/login`
    );
  });

  it('offers only the password when single sign-on is off or in the mobile app', async () => {
    mockListSsoSignInOptions.mockRejectedValue(new ApiError('Not Found', 404, 'NOT_FOUND'));
    const { unmount } = render(<Login />);
    await waitFor(() => expect(mockListSsoSignInOptions).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmount();

    mockIsNative.mockReturnValue(true);
    render(<Login />);
    expect(mockListSsoSignInOptions).toHaveBeenCalledTimes(1);
  });

  it('links to the password reset when the system can email one', async () => {
    mockGetSystemInfo.mockResolvedValue({ success: true, data: { passwordResetAvailable: true } });
    render(<Login />);
    expect(await screen.findByRole('link', { name: /forgot your password/i })).toHaveAttribute('href', '/forgot-password');
  });

  it('shows no reset link when the system cannot email one', async () => {
    render(<Login />);
    await waitFor(() => expect(mockGetSystemInfo).toHaveBeenCalled());
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it.each([
    ['SSO_STATE_MISMATCH', /cancelled or took too long/i],
    ['SSO_EMAIL_UNVERIFIED', /did not confirm your email address/i],
    ['SSO_ACCOUNT_INACTIVE', /not active/i],
    ['SSO_TWO_FACTOR', /sign in with your password and code/i],
    ['SSO_NO_ACCOUNT', /ask an administrator to create one/i],
    ['SOMETHING_ELSE', /single sign-on did not work/i],
  ])('says what to do after a single sign-on that failed with %s (#1181)', (code, message) => {
    mockSearch = `?ssoError=${code}`;
    render(<Login />);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
  });

  it('renders the email + password fields', () => {
    render(<Login />);
    expect(screen.getByRole('textbox', { name: /email/i })).toBeInTheDocument();
    // Bootstrap renders password as type="password"; query by label.
    expect(screen.getByLabelText(/password/i)).toBeInTheDocument();
  });

  it('submits the form and navigates to /dashboard on success', async () => {
    mockLogin.mockResolvedValue(undefined);
    render(<Login />);
    await userEvent.type(
      screen.getByRole('textbox', { name: /email/i }),
      'a@x.com'
    );
    await userEvent.type(screen.getByLabelText(/password/i), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /sign in|login|submit/i }));
    await waitFor(() => expect(mockLogin).toHaveBeenCalled());
    expect(mockLogin).toHaveBeenCalledWith({ email: 'a@x.com', password: 'pw' });
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true });
  });

  it('shows the error message when login throws', async () => {
    mockLogin.mockRejectedValue(new Error('Invalid email or password'));
    render(<Login />);
    await userEvent.type(
      screen.getByRole('textbox', { name: /email/i }),
      'a@x.com'
    );
    await userEvent.type(screen.getByLabelText(/password/i), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: /sign in|login|submit/i }));
    expect(await screen.findByText(/invalid email or password/i)).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('reveals the 2FA field on TWO_FACTOR_REQUIRED and resubmits with the code', async () => {
    mockLogin.mockRejectedValueOnce(
      new ApiError('Two-factor authentication code required', 401, 'TWO_FACTOR_REQUIRED')
    );
    render(<Login />);
    await userEvent.type(
      screen.getByRole('textbox', { name: /email/i }),
      'a@x.com'
    );
    await userEvent.type(screen.getByLabelText(/^password/i), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /sign in|login|submit/i }));

    // The code field appears; no error alert is shown for this state.
    const codeField = await screen.findByLabelText(/two-factor code/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    mockLogin.mockResolvedValueOnce(undefined);
    await userEvent.type(codeField, '123456');
    await userEvent.click(screen.getByRole('button', { name: /sign in|login|submit/i }));

    await waitFor(() =>
      expect(mockLogin).toHaveBeenLastCalledWith({
        email: 'a@x.com',
        password: 'pw',
        code: '123456',
        methodType: 'totp',
      })
    );
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true });
  });

  it('offers a method picker and requests an email challenge before revealing the code field', async () => {
    mockLogin.mockRejectedValueOnce(
      new ApiError('Two-factor authentication code required', 401, 'TWO_FACTOR_REQUIRED', {
        methods: ['email', 'webauthn'],
      })
    );
    mockRequestLoginChallenge.mockResolvedValueOnce({ success: true, data: null });
    render(<Login />);
    await userEvent.type(screen.getByRole('textbox', { name: /email/i }), 'a@x.com');
    await userEvent.type(screen.getByLabelText(/^password/i), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /sign in|login|submit/i }));

    // No TOTP among the methods, so 'email' becomes the default selection.
    expect(await screen.findByRole('button', { name: /send code to my email/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /passkey/i })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /send code to my email/i }));
    expect(mockRequestLoginChallenge).toHaveBeenCalledWith('a@x.com', 'pw', 'email');

    const codeField = await screen.findByLabelText(/code from your email/i);
    mockLogin.mockResolvedValueOnce(undefined);
    await userEvent.type(codeField, '654321');
    await userEvent.click(screen.getByRole('button', { name: /sign in|login|submit/i }));

    await waitFor(() =>
      expect(mockLogin).toHaveBeenLastCalledWith({
        email: 'a@x.com',
        password: 'pw',
        code: '654321',
        methodType: 'email',
      })
    );
  });

  it.each(['totp', 'webauthn', 'email'])('takes a recovery code when %s is the only method and cannot be used', async (method) => {
    mockLogin.mockRejectedValueOnce(
      new ApiError('Two-factor authentication code required', 401, 'TWO_FACTOR_REQUIRED', { methods: [method] })
    );
    render(<Login />);
    await userEvent.type(screen.getByRole('textbox', { name: /email/i }), 'a@x.com');
    await userEvent.type(screen.getByLabelText(/^password/i), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Use a recovery code instead' }));

    mockLogin.mockResolvedValueOnce(undefined);
    // Its letters cannot be typed on the numeric keypad the other codes get.
    expect(screen.getByLabelText('Recovery code')).toHaveAttribute('inputmode', 'text');
    await userEvent.type(screen.getByLabelText('Recovery code'), 'ABCDE-FGHIJ');
    await userEvent.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() =>
      expect(mockLogin).toHaveBeenLastCalledWith({
        email: 'a@x.com',
        password: 'pw',
        code: 'ABCDE-FGHIJ',
        methodType: method,
      })
    );
    expect(mockRequestLoginChallenge).not.toHaveBeenCalled();
  });
});
