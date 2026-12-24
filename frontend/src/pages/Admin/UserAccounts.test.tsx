/**
 * User accounts.
 *
 * Three things carry weight. The control says Deactivate because that is what
 * happens — the endpoint is DELETE and the row stays, with its history and its
 * audit trail. Deactivated accounts remain listed, because hiding them makes a
 * disabled account indistinguishable from one that never existed. And an
 * account is created with an invitation unless a password is asked for.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import UserAccounts from './UserAccounts';
import { createUserBody } from '@staff-scheduler/shared';

const okResponse = <T,>(data: T) => Promise.resolve({ success: true as const, data });

let permissions: string[];
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 5, permissions } }),
}));

const getUserAccounts = jest.fn();
const createUserAccount = jest.fn();
const updateUserAccount = jest.fn();
const deactivateUserAccount = jest.fn();
const sendPasswordLink = jest.fn();
const erasePersonalData = jest.fn();
const getUserAccount = jest.fn();

jest.mock('../../services/userAccountService', () => ({
  __esModule: true,
  getUserAccounts: (...a: unknown[]) => getUserAccounts(...a),
  getUserAccount: (id: number) => getUserAccount(id),
  createUserAccount: (...a: unknown[]) => createUserAccount(...a),
  updateUserAccount: (...a: unknown[]) => updateUserAccount(...a),
  deactivateUserAccount: (...a: unknown[]) => deactivateUserAccount(...a),
  sendPasswordLink: (id: number) => sendPasswordLink(id),
  erasePersonalData: (id: number, name: string) => erasePersonalData(id, name),
}));

jest.mock('../../hooks/useRbac', () => ({
  useRolesAndPermissionsQuery: (enabled: boolean) => ({
    data: enabled ? { roles: [{ id: 2, name: 'Manager' }], permissions: [] } : undefined,
  }),
}));

jest.mock('../../hooks/useOrg', () => ({
  useOrgUnitsQuery: () => ({
    data: { units: [{ id: 4, name: 'Clinic', isActive: true }, { id: 5, name: 'Closed', isActive: false }] },
  }),
}));

const account = (over: Record<string, unknown> = {}) => ({
  id: 1,
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  isActive: true,
  lastLogin: null,
  roles: [{ id: 2, name: 'Manager' }],
  ...over,
});

beforeEach(() => {
  permissions = ['user.read', 'user.manage', 'role.manage'];
  getUserAccounts.mockReset().mockImplementation(() => okResponse([account()]));
  getUserAccount.mockReset().mockImplementation((id: number) => okResponse(account({ id, futureShifts: 3, futureOnCallPeriods: 1 })));
  createUserAccount.mockReset().mockImplementation(() => okResponse(account({ id: 2 })));
  updateUserAccount.mockReset().mockImplementation(() => okResponse(account()));
  deactivateUserAccount.mockReset().mockImplementation(() => okResponse(undefined));
});

describe('listing', () => {
  it('shows an account with its roles', async () => {
    render(<UserAccounts />);
    expect(await screen.findByRole('cell', { name: 'Ada Lovelace' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Manager' })).toBeInTheDocument();
  });

  it('keeps a deactivated account visible', async () => {
    getUserAccounts.mockImplementation(() => okResponse([account({ isActive: false })]));
    render(<UserAccounts />);
    // Hiding it would make a disabled account indistinguishable from one that
    // never existed — which is the question someone is asking when they cannot
    // find a colleague.
    expect(await screen.findByText('Deactivated')).toBeInTheDocument();
  });

  it('says this is the account, not the employee record', async () => {
    render(<UserAccounts />);
    // "User" and "employee" are the same word to most readers, and conflating
    // them is how a deactivated account keeps appearing in a roster.
    expect(
      await screen.findByText(/separate from the employee record/i)
    ).toBeInTheDocument();
  });
});

/** Fills the form up to the choice between an invitation and a password. */
const fillGrace = async () => {
  render(<UserAccounts />);
  await screen.findByRole('cell', { name: 'Ada Lovelace' });
  await userEvent.type(screen.getByLabelText('Email'), 'grace@example.com');
  await userEvent.type(screen.getByLabelText('First name'), 'Grace');
  await userEvent.type(screen.getByLabelText('Last name'), 'Hopper');
  await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Clinic');
};
const submit = () => userEvent.click(screen.getByRole('button', { name: 'Create account' }));

/** The body sent, after checking that the schema `POST /users` validates with accepts and keeps all of it. */
const sentBody = async () => {
  await waitFor(() => expect(createUserAccount).toHaveBeenCalled());
  const body = createUserAccount.mock.calls[0][0];
  expect(createUserBody.parse(body)).toEqual(body);
  return body;
};

describe('creating', () => {
  it('invites by default, and shows the link when the system sends no email', async () => {
    const link = 'https://app.example/set-password#token=t';
    createUserAccount.mockImplementation(() =>
      okResponse({ ...account({ id: 2, email: 'grace@example.com' }), invitationLink: link })
    );
    await fillGrace();
    await submit();

    // No roleIds: the server gives the default role. An empty array would mean no role.
    expect(screen.getByRole('option', { name: 'Default role' })).toBeInTheDocument();
    expect(screen.getByLabelText('Role')).toHaveAccessibleDescription(/For the whole organization, not only the org unit/);
    expect(await sentBody()).toEqual({
      email: 'grace@example.com',
      firstName: 'Grace',
      lastName: 'Hopper',
      orgUnitId: 4,
      sendInvitation: true,
    });
    expect(await screen.findByLabelText(/give grace@example\.com this one-time link/i)).toHaveValue(link);
  });

  it('says so when the invitation was emailed', async () => {
    createUserAccount.mockImplementation(() =>
      okResponse({ ...account({ id: 2, email: 'grace@example.com' }), invitationLink: null })
    );
    await fillGrace();
    await submit();
    expect(await screen.findByText('A link to choose a password is on its way to grace@example.com.')).toBeInTheDocument();
  });

  it('sends an initial password instead when asked to', async () => {
    await fillGrace();
    await userEvent.click(screen.getByLabelText('Set an initial password'));
    const field = screen.getByLabelText('Initial password');
    expect(field).toBeRequired();
    expect(field).toHaveAttribute('minlength', '8');
    expect(field).toHaveAttribute('type', 'password');
    await userEvent.type(field, 'correct-horse');
    await submit();

    expect(await sentBody()).toEqual({
      email: 'grace@example.com',
      firstName: 'Grace',
      lastName: 'Hopper',
      orgUnitId: 4,
      password: 'correct-horse',
    });
    expect(screen.queryByText(/is on its way/i)).not.toBeInTheDocument();
  });

  it('requires an org unit, and offers only the active ones', async () => {
    await fillGrace();
    const select = screen.getByLabelText('Org unit');
    expect(select).toBeRequired();
    expect(screen.queryByRole('option', { name: 'Closed' })).not.toBeInTheDocument();
    await userEvent.selectOptions(select, 'Choose an org unit');
    await submit();
    expect(createUserAccount).not.toHaveBeenCalled();
  });

  it('sends the chosen role', async () => {
    await fillGrace();
    await userEvent.selectOptions(screen.getByLabelText('Role'), '2');
    await submit();
    expect(await sentBody()).toMatchObject({ roleIds: [2] });
  });

  it('relays a refused role assignment', async () => {
    createUserAccount.mockImplementation(() =>
      Promise.reject(new Error('Cannot assign a role you do not hold'))
    );
    await fillGrace();
    await submit();

    // The server blocks privilege escalation through role assignment by name.
    expect(await screen.findByRole('alert')).toHaveTextContent(/role you do not hold/);
  });
});

describe('sending a link to set a password', () => {
  it('is an invitation until the person has signed in', async () => {
    sendPasswordLink.mockImplementation(() => okResponse({ passwordLink: null }));
    render(<UserAccounts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send invitation' }));
    expect(await screen.findByText('A link to choose a password is on its way to ada@example.com.')).toBeInTheDocument();
    expect(sendPasswordLink).toHaveBeenCalledWith(1);
  });

  it('is a reset afterwards, and shows the link when the system sends no email', async () => {
    const link = 'https://app.example/set-password#token=t';
    getUserAccounts.mockImplementation(() => okResponse([account({ lastLogin: '2026-01-01T08:00:00.000Z' })]));
    sendPasswordLink.mockImplementation(() => okResponse({ passwordLink: link }));
    render(<UserAccounts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Password link' }));
    expect(await screen.findByLabelText(/give ada@example\.com this one-time link/i)).toHaveValue(link);
  });

  it('does not claim an invitation when the server withholds the last sign-in', async () => {
    getUserAccounts.mockImplementation(() => okResponse([account({ lastLogin: undefined })]));
    render(<UserAccounts />);
    expect(await screen.findByRole('button', { name: 'Password link' })).toBeInTheDocument();
  });

  it.each([
    ['deactivated', { isActive: false }],
    ['the administrator\'s own', { id: 5 }],
  ])('is not offered for an account that is %s', async (_why, over) => {
    getUserAccounts.mockImplementation(() => okResponse([account(over)]));
    render(<UserAccounts />);
    await screen.findByRole('cell', { name: 'Ada Lovelace' });
    expect(screen.queryByRole('button', { name: /invitation|password link/i })).not.toBeInTheDocument();
  });
});

describe('deactivating', () => {
  it('calls the action Deactivate, not Delete', async () => {
    render(<UserAccounts />);
    await screen.findByRole('cell', { name: 'Ada Lovelace' });
    // The endpoint is DELETE and the row stays, with its history and its audit
    // trail. A button promising removal would be lying.
    expect(screen.getByRole('button', { name: 'Deactivate' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });

  const openDeactivate = async () => {
    render(<UserAccounts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
    return within(screen.getByRole('dialog', { name: 'Deactivate Ada Lovelace' }));
  };

  it('deactivates an account once the number of freed duties was shown', async () => {
    const dialog = await openDeactivate();
    expect(await dialog.findByText(/Left without this person: future shifts 3, on-call periods 1\./)).toBeInTheDocument();
    expect(getUserAccount).toHaveBeenCalledWith(1);
    expect(deactivateUserAccount).not.toHaveBeenCalled();

    await userEvent.click(dialog.getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(deactivateUserAccount).toHaveBeenCalledWith(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('changes nothing when it is cancelled', async () => {
    const dialog = await openDeactivate();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(deactivateUserAccount).not.toHaveBeenCalled();
  });

  it('still says that duties are freed when their number cannot be read', async () => {
    getUserAccount.mockImplementation(() => Promise.reject(new Error('Not found')));
    const dialog = await openDeactivate();
    expect(dialog.getByText(/future shifts and on-call periods of this person will be left without them/)).toBeInTheDocument();
  });

  it('offers reactivation on a deactivated account', async () => {
    getUserAccounts.mockImplementation(() => okResponse([account({ isActive: false })]));
    render(<UserAccounts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Reactivate' }));
    await waitFor(() =>
      expect(updateUserAccount).toHaveBeenCalledWith(1, { isActive: true })
    );
  });
});

describe('personal data', () => {
  beforeEach(() => {
    permissions = ['user.read', 'privacy.manage'];
    erasePersonalData.mockReset().mockImplementation(() => okResponse(undefined));
  });

  const openErase = async () => {
    render(<UserAccounts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Erase data' }));
    return within(screen.getByRole('dialog'));
  };

  it('links to the export of the person', async () => {
    render(<UserAccounts />);
    expect(await screen.findByRole('link', { name: 'Export data' })).toHaveAttribute(
      'href',
      expect.stringMatching(/\/users\/1\/export$/)
    );
  });

  it('erases only once the full name is typed', async () => {
    const dialog = await openErase();
    expect(await dialog.findByText('Left without this person: future shifts 3, on-call periods 1.')).toBeInTheDocument();
    const name = dialog.getByLabelText('Type Ada Lovelace to confirm');
    await userEvent.type(name, 'Ada');
    await userEvent.click(dialog.getByRole('button', { name: 'Erase data' }));
    expect(await dialog.findByText('The name does not match.')).toBeInTheDocument();
    expect(erasePersonalData).not.toHaveBeenCalled();

    await userEvent.type(name, ' Lovelace');
    await userEvent.click(dialog.getByRole('button', { name: 'Erase data' }));
    await waitFor(() => expect(erasePersonalData).toHaveBeenCalledWith(1, 'Ada Lovelace'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keeps the dialog open with the reason when the server refuses', async () => {
    erasePersonalData.mockImplementation(() => Promise.reject(new Error('The last administrator cannot be erased')));
    const dialog = await openErase();
    await userEvent.type(dialog.getByLabelText('Type Ada Lovelace to confirm'), 'Ada Lovelace');
    await userEvent.click(dialog.getByRole('button', { name: 'Erase data' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('The last administrator cannot be erased');
  });

  it('does not offer to erase one\'s own account', async () => {
    getUserAccounts.mockImplementation(() => okResponse([account({ id: 5 })]));
    render(<UserAccounts />);
    expect(await screen.findByRole('link', { name: 'Export data' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Erase data' })).not.toBeInTheDocument();
  });

  it('offers nothing on an erased account', async () => {
    permissions = ['user.read', 'user.manage', 'privacy.manage'];
    getUserAccounts.mockImplementation(() =>
      okResponse([account({ isActive: false, erasedAt: '2026-12-01T08:00:00.000Z' })])
    );
    render(<UserAccounts />);
    expect(await screen.findByText('Erased')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Export data' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /erase data|reactivate/i })).not.toBeInTheDocument();
  });

  it('is hidden without privacy.manage', async () => {
    permissions = ['user.read', 'user.manage'];
    render(<UserAccounts />);
    expect(await screen.findByRole('button', { name: 'Deactivate' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Export data' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Erase data' })).not.toBeInTheDocument();
  });
});

describe('permissions', () => {
  it('shows accounts but no controls without user.manage', async () => {
    permissions = ['user.read'];
    render(<UserAccounts />);
    await screen.findByRole('cell', { name: 'Ada Lovelace' });

    expect(screen.queryByRole('button', { name: 'Create account' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deactivate' })).not.toBeInTheDocument();
  });

  it('neither fetches nor offers roles without role.manage', async () => {
    permissions = ['user.read', 'user.manage'];
    render(<UserAccounts />);
    expect(await screen.findByRole('button', { name: 'Create account' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Role')).not.toBeInTheDocument();
  });

  it('does not fetch anything without a read permission', async () => {
    permissions = [];
    render(<UserAccounts />);
    expect(await screen.findByText(/do not have permission/i)).toBeInTheDocument();
    // Gated with `enabled`: a list nobody may see should not be requested.
    expect(getUserAccounts).not.toHaveBeenCalled();
  });
});
