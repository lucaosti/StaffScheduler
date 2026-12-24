/**
 * Tests for Delegations page.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor, within } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import Delegations from './Delegations';

jest.mock('../../services/delegationService', () => ({
  listDelegations: jest.fn(),
  createDelegation: jest.fn(),
  revokeDelegation: jest.fn(),
  listUnitDelegableCodes: jest.fn(),
}));

jest.mock('../../services/employeeService', () => ({ getEmployees: jest.fn() }));
jest.mock('../../services/orgService', () => ({ listUnits: jest.fn(), getTree: jest.fn() }));
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 5, permissions: ['audit.read', 'schedule.read', 'role.manage'] } }),
}));

const { getEmployees: mockGetEmployees } = jest.requireMock('../../services/employeeService') as { getEmployees: jest.Mock };
const { listUnits: mockListUnits, getTree: mockGetTree } = jest.requireMock('../../services/orgService') as {
  listUnits: jest.Mock;
  getTree: jest.Mock;
};

const {
  listDelegations: mockList,
  createDelegation: mockCreate,
  revokeDelegation: mockRevoke,
  listUnitDelegableCodes: mockUnitDelegable,
} = jest.requireMock('../../services/delegationService') as {
  listDelegations: jest.Mock;
  createDelegation: jest.Mock;
  revokeDelegation: jest.Mock;
  listUnitDelegableCodes: jest.Mock;
};

const ACTIVE = {
  id: 1,
  delegatorId: 5,
  delegatorName: 'Sara Conti',
  delegateeId: 7,
  delegateeName: 'Anna Rossi',
  permissionCodes: ['schedule.manage', 'employee.read'],
  scopeOrgUnitId: 4,
  scopeOrgUnitName: 'Ward A',
  startsAt: '2024-01-10T00:00:00.000Z',
  expiresAt: '2024-02-10T00:00:00.000Z',
  isActive: true,
  createdAt: '2024-01-10T00:00:00.000Z',
  updatedAt: '2024-01-10T00:00:00.000Z',
};

const INACTIVE = {
  ...ACTIVE,
  id: 2,
  delegateeId: 9,
  delegateeName: 'Luca Verdi',
  scopeOrgUnitId: null,
  scopeOrgUnitName: null,
  permissionCodes: ['audit.read'],
  isActive: false,
};

const makeResponse = (items = [ACTIVE, INACTIVE]) => ({
  success: true,
  data: items,
});

beforeEach(() => {
  mockList.mockResolvedValue(makeResponse());
  mockCreate.mockResolvedValue({ success: true, data: { ...ACTIVE, id: 99 } });
  mockRevoke.mockResolvedValue({ success: true, data: null });
  mockUnitDelegable.mockResolvedValue({ success: true, data: { permissionCodes: ['schedule.read', 'timeoff.approve'] } });
  mockGetEmployees.mockResolvedValue({
    success: true,
    data: [
      { id: 5, firstName: 'Sara', lastName: 'Conti', isActive: true },
      { id: 7, firstName: 'Anna', lastName: 'Rossi', isActive: true },
    ],
  });
  mockListUnits.mockResolvedValue({ success: true, data: [{ id: 4, name: 'Ward A', isActive: true }] });
  mockGetTree.mockResolvedValue({ success: true, data: [] });
});

afterEach(() => jest.clearAllMocks());

describe('<Delegations />', () => {
  it('renders the page heading', async () => {
    render(<Delegations />);
    expect(screen.getByRole('heading', { name: /delegations/i })).toBeInTheDocument();
  });

  it('names who gave what to whom, and for which unit', async () => {
    render(<Delegations />);
    const active = (await screen.findByText('Anna Rossi')).closest('tr')!;
    for (const text of ['Sara Conti', 'Manage schedules', 'See employees', 'Ward A']) {
      expect(within(active).getByText(text)).toBeInTheDocument();
    }
    expect(within(screen.getByText('Luca Verdi').closest('tr')!).getByText('Whole organization')).toBeInTheDocument();
  });

  it('shows empty state when no delegations', async () => {
    mockList.mockResolvedValue(makeResponse([]));
    render(<Delegations />);
    expect(await screen.findByText(/no delegations found/i)).toBeInTheDocument();
  });

  it('shows error alert on load failure', async () => {
    mockList.mockRejectedValue(new Error('Unauthorized'));
    render(<Delegations />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unauthorized');
    expect(screen.queryByText(/no delegations found/i)).not.toBeInTheDocument();
  });

  it('shows Revoke button only for active delegations', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    expect(screen.getByRole('button', { name: /revoke delegation to anna rossi/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /revoke delegation to luca verdi/i })).not.toBeInTheDocument();
  });

  it('does not offer to revoke a delegation the person received', async () => {
    mockList.mockResolvedValue(
      makeResponse([{ ...ACTIVE, delegatorId: 7, delegatorName: 'Anna Rossi', delegateeId: 5, delegateeName: 'Sara Conti' }])
    );
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    expect(screen.queryByRole('button', { name: /revoke/i })).not.toBeInTheDocument();
  });

  it('shows Active/Inactive status badges', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    // getAllByText because the column header <th>Active</th> also matches; verify at least one badge
    expect(screen.getAllByText('Active').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });

  it('opens revoke modal when Revoke is clicked', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await userEvent.click(screen.getByRole('button', { name: /revoke delegation to anna rossi/i }));
    expect(screen.getByRole('dialog', { name: /revoke delegation to anna rossi/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/justification/i)).toBeInTheDocument();
  });

  it('calls revokeDelegation and reloads on confirm', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await userEvent.click(screen.getByRole('button', { name: /revoke delegation to anna rossi/i }));
    await userEvent.type(screen.getByLabelText(/justification/i), 'User left team');
    await userEvent.click(screen.getByRole('button', { name: /confirm revoke/i }));

    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith(1, 'User left team'));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('calls revokeDelegation with null justification when note is empty', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await userEvent.click(screen.getByRole('button', { name: /revoke delegation to anna rossi/i }));
    await userEvent.click(screen.getByRole('button', { name: /confirm revoke/i }));

    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith(1, null));
  });

  it('opens New Delegation modal', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await userEvent.click(screen.getByRole('button', { name: /new delegation/i }));
    expect(screen.getByRole('dialog', { name: /new delegation/i })).toBeInTheDocument();
  });

  it('validates required fields before creating', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await userEvent.click(screen.getByRole('button', { name: /new delegation/i }));
    await userEvent.click(screen.getByRole('button', { name: /submit delegation/i }));

    expect(await screen.findByText(/choose who receives the permissions/i)).toBeInTheDocument();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  // The server refuses a unit-scoped delegation of an organization-wide code;
  // the form offers only the ones it lists and explains why (round-3 review).
  it('offers the caller\'s own permissions, and only the unit-delegable ones once a unit is set', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await userEvent.click(screen.getByRole('button', { name: /new delegation/i }));
    const offered = () =>
      within(screen.getByLabelText(/^permissions/i)).getAllByRole('option').slice(1).map((option) => option.textContent);
    expect(offered()).toEqual(['See the audit log', 'See schedules', 'Manage roles']);

    await screen.findByRole('option', { name: 'Ward A' });
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Ward A');
    expect(await screen.findByTestId('unit-scope-hint')).toBeInTheDocument();
    await waitFor(() => expect(offered()).toEqual(['See schedules']));
  });

  const fillForm = async () => {
    await userEvent.click(screen.getByRole('button', { name: /new delegation/i }));
    await screen.findByRole('option', { name: 'Anna Rossi' });
    expect(screen.queryByRole('option', { name: 'Sara Conti' })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText(/delegate to/i), 'Anna Rossi');
    await userEvent.selectOptions(screen.getByLabelText(/^permissions/i), 'See the audit log');
    await userEvent.type(screen.getByLabelText(/expires at/i), '2025-12-31T00:00');
  };

  it('refuses to submit a permission chosen before the unit was set', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await fillForm();
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Ward A');
    await userEvent.click(screen.getByRole('button', { name: /submit delegation/i }));

    expect(await screen.findByText(/"See the audit log" applies to the whole organization/i)).toBeInTheDocument();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('takes a chosen permission off again', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await fillForm();
    await userEvent.click(screen.getByRole('button', { name: 'Remove permission: See the audit log' }));
    await userEvent.click(screen.getByRole('button', { name: /submit delegation/i }));

    expect(await screen.findByText('Choose at least one permission.')).toBeInTheDocument();
  });

  it('creates a delegation and reloads', async () => {
    render(<Delegations />);
    await screen.findByText('Anna Rossi');

    await fillForm();
    await userEvent.click(screen.getByRole('button', { name: /submit delegation/i }));

    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      delegateeId: 7,
      permissionCodes: ['audit.read'],
      expiresAt: new Date('2025-12-31T00:00').toISOString(),
    })));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
