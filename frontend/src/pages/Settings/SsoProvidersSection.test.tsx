/**
 * The identity-provider screen: adding, editing and removing a provider, and
 * what it says about the client secret and about trusting addresses.
 *
 * @author Luca Ostinelli
 */

import { render, screen, waitFor, within } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import SsoProvidersSection from './SsoProvidersSection';

const mockList = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockDelete = jest.fn();

jest.mock('../../services/ssoProviderService', () => ({
  listSsoProviders: () => mockList(),
  createSsoProvider: (...args: unknown[]) => mockCreate(...args),
  updateSsoProvider: (...args: unknown[]) => mockUpdate(...args),
  deleteSsoProvider: (...args: unknown[]) => mockDelete(...args),
}));

jest.mock('../../services/rbacService', () => ({
  listRoles: () => Promise.resolve({ success: true, data: [{ id: 4, name: 'Employee' }] }),
  listPermissions: () => Promise.resolve({ success: true, data: [] }),
}));

const mockPermissions = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, permissions: mockPermissions() } }),
}));

const callbackUrl = 'https://app.example.com/api/v1/auth/sso/1/callback';
const provider = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'Contoso',
  issuer: 'https://idp.example.com',
  clientId: 'client-1',
  hasClientSecret: true,
  authorizationUrl: 'https://idp.example.com/authorize',
  tokenUrl: 'https://idp.example.com/token',
  jwksUrl: 'https://idp.example.com/jwks',
  isActive: true,
  jitProvisioningEnabled: false,
  trustsEmails: false,
  defaultRoleId: null,
  callbackUrl,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions.mockReturnValue(['settings.manage', 'role.manage']);
  mockList.mockResolvedValue({ success: true, data: [provider()] });
  mockCreate.mockResolvedValue({ success: true, data: provider() });
  mockUpdate.mockResolvedValue({ success: true, data: provider() });
  mockDelete.mockResolvedValue({ success: true });
});

const openEdit = async () => userEvent.click(await screen.findByRole('button', { name: 'Edit Contoso' }));
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));

describe('<SsoProvidersSection />', () => {
  it('lists each provider with the callback address to register', async () => {
    render(<SsoProvidersSection />);
    expect(await screen.findByText('Contoso')).toBeInTheDocument();
    expect(screen.getByText(callbackUrl)).toBeInTheDocument();
    expect(screen.queryByText(/cannot read its client secret/i)).not.toBeInTheDocument();
  });

  it('asks for the secret again when the server cannot read it', async () => {
    mockList.mockResolvedValue({ success: true, data: [provider({ hasClientSecret: false })] });
    render(<SsoProvidersSection />);
    expect(await screen.findByText(/cannot read its client secret/i)).toBeInTheDocument();
  });

  it('adds a provider, strict about addresses unless told otherwise', async () => {
    mockList.mockResolvedValue({ success: true, data: [] });
    render(<SsoProvidersSection />);
    expect(await screen.findByText(/no identity provider yet/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /add provider/i }));

    // Nothing is sent while a field is missing.
    await save();
    await waitFor(() => expect(screen.getByLabelText('Client secret')).toHaveClass('is-invalid'));
    expect(mockCreate).not.toHaveBeenCalled();

    const { name, issuer, clientId, authorizationUrl, tokenUrl, jwksUrl } = provider();
    await userEvent.type(screen.getByLabelText('Name'), name);
    await userEvent.type(screen.getByLabelText('Issuer'), issuer);
    await userEvent.type(screen.getByLabelText('Client ID'), clientId);
    await userEvent.type(screen.getByLabelText('Authorization URL'), authorizationUrl);
    await userEvent.type(screen.getByLabelText('Token URL'), tokenUrl);
    await userEvent.type(screen.getByLabelText(/signing keys url/i), jwksUrl);
    await userEvent.type(screen.getByLabelText('Client secret'), 'secret-1');
    await userEvent.click(screen.getByLabelText(/create an account at the first sign-in/i));
    await userEvent.selectOptions(await screen.findByLabelText(/role of the accounts/i), 'Employee');
    await save();

    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          name,
          issuer,
          clientId,
          clientSecret: 'secret-1',
          authorizationUrl,
          tokenUrl,
          jwksUrl,
          jitProvisioningEnabled: true,
          trustsEmails: false,
          defaultRoleId: 4,
        })
      )
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('explains the risk of trusting the addresses, and saves the choice without a secret', async () => {
    render(<SsoProvidersSection />);
    await openEdit();
    expect(screen.getByText(/anyone who can set an address there can sign in as the person/i)).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText(/trust the email addresses/i));
    await save();

    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [id, body] = mockUpdate.mock.calls[0];
    expect(id).toBe(1);
    expect(body).toMatchObject({ trustsEmails: true, isActive: true });
    expect(body.clientSecret).toBeUndefined();
  });

  it('keeps the default role for an administrator who cannot list roles', async () => {
    mockPermissions.mockReturnValue(['settings.manage']);
    mockList.mockResolvedValue({ success: true, data: [provider({ defaultRoleId: 4 })] });
    render(<SsoProvidersSection />);
    await openEdit();
    expect(screen.queryByLabelText(/role of the accounts/i)).not.toBeInTheDocument();
    await save();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(1, expect.objectContaining({ defaultRoleId: 4 })));
  });

  it('shows why the server refused and keeps the form open', async () => {
    mockUpdate.mockRejectedValue(new Error('Single sign-on is not available: set SSO_SECRET_KEY on the server'));
    render(<SsoProvidersSection />);
    await openEdit();
    await userEvent.type(screen.getByLabelText('Client secret'), 'secret-2');
    await save();
    expect(await screen.findByRole('alert')).toHaveTextContent(/SSO_SECRET_KEY/);
    expect(screen.getByLabelText('Client secret')).toHaveValue('secret-2');
  });

  it('removes a provider after confirmation', async () => {
    render(<SsoProvidersSection />);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Contoso' }));
    expect(mockDelete).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith(1));
  });
});
