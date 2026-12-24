import { screen, within, render as rtlRender, waitFor } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { orgKeys } from '../../hooks/useOrg';

const mockListUnits = jest.fn();
const mockGetTree = jest.fn();
const mockCreateUnit = jest.fn();
const mockDeleteUnit = jest.fn();

const mockListMembers = jest.fn();
const mockAddMember = jest.fn();
const mockSetPrimary = jest.fn();
const mockRemoveMember = jest.fn();

const mockListLoans = jest.fn();
const mockCreateLoan = jest.fn();
const mockApproveLoan = jest.fn();
const mockRejectLoan = jest.fn();
const mockCancelLoan = jest.fn();

jest.mock('../../services/orgService', () => ({
  __esModule: true,
  listUnits: (...args: unknown[]) => mockListUnits(...args),
  getTree: (...args: unknown[]) => mockGetTree(...args),
  createUnit: (...args: unknown[]) => mockCreateUnit(...args),
  deleteUnit: (...args: unknown[]) => mockDeleteUnit(...args),
  listMembers: (...args: unknown[]) => mockListMembers(...args),
  addMember: (...args: unknown[]) => mockAddMember(...args),
  setPrimaryMember: (...args: unknown[]) => mockSetPrimary(...args),
  removeMember: (...args: unknown[]) => mockRemoveMember(...args),
  listLoans: (...args: unknown[]) => mockListLoans(...args),
  createLoan: (...args: unknown[]) => mockCreateLoan(...args),
  approveLoan: (...args: unknown[]) => mockApproveLoan(...args),
  rejectLoan: (...args: unknown[]) => mockRejectLoan(...args),
  cancelLoan: (...args: unknown[]) => mockCancelLoan(...args),
}));

jest.mock('../../services/employeeService', () => ({
  __esModule: true,
  getEmployees: () => Promise.resolve({ success: true, data: [] }),
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, email: 'admin@x', role: 'admin', permissions: ['org_unit.manage', 'org_unit.read'] },
  }),
}));

const OrgManagement = require('./OrgManagement').default;

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

const createUnit = async (name: string) => {
  const open = await screen.findByRole('button', { name: 'New unit' });
  await waitFor(() => expect(open).toBeEnabled());
  await userEvent.click(open);
  await userEvent.type(screen.getByLabelText('Unit name'), name);
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
};

describe('<OrgManagement />', () => {
  beforeEach(() => {
    mockListUnits.mockResolvedValue(ok([{ id: 10, name: 'ER', parentId: null, managerUserId: 1 }]));
    mockGetTree.mockResolvedValue(ok([{ id: 10, name: 'ER', managerUserId: 1, children: [], isActive: true }]));
    mockListLoans.mockResolvedValue(
      ok([
        {
          id: 50,
          userId: 2,
          requestedBy: 1,
          fromOrgUnitId: 10,
          toOrgUnitId: 10,
          startDate: '2026-04-01',
          endDate: '2026-04-02',
          status: 'pending',
        },
      ])
    );
    mockListMembers.mockResolvedValue(
      ok([
        { id: 1, userId: 2, orgUnitId: 10, isPrimary: false, roleInUnit: 'member', assignedAt: 'x' },
      ])
    );

    mockCreateUnit.mockResolvedValue(ok({ id: 11 }));
    mockDeleteUnit.mockResolvedValue(ok(undefined));
    mockAddMember.mockResolvedValue(ok(undefined));
    mockSetPrimary.mockResolvedValue(ok(undefined));
    mockRemoveMember.mockResolvedValue(ok(undefined));
    mockCreateLoan.mockResolvedValue(ok({ id: 99 }));
    mockApproveLoan.mockResolvedValue(ok({ id: 50 }));
    mockRejectLoan.mockResolvedValue(ok({ id: 50 }));
    mockCancelLoan.mockResolvedValue(ok({ id: 50 }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('covers tree, members, and loans actions', async () => {
    render(<OrgManagement />);
    expect(await screen.findByRole('heading', { name: /^organization$/i })).toBeInTheDocument();

    // Tree: create unit
    await createUnit('ICU');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockCreateUnit).toHaveBeenCalled();

    // Tree: delete unit, confirmed in the dialog
    const treeTable = screen.getByRole('table');
    const treeRow = within(treeTable)
      .getAllByRole('row')
      .find((r) => within(r).queryByText(/^ER$/i));
    expect(treeRow).toBeTruthy();
    const deleteBtn = within(treeRow as HTMLElement).getByRole('button', { name: /delete/i });
    await userEvent.click(deleteBtn);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^delete$/i }));
    expect(mockDeleteUnit).toHaveBeenCalled();

    // Members: switch tab, select unit, add member, set primary, remove
    await userEvent.click(screen.getAllByRole('button', { name: /^members$/i })[0]);
    await userEvent.selectOptions(screen.getByRole('combobox'), '10');
    await userEvent.type(screen.getByPlaceholderText(/user id/i), '2');
    await userEvent.click(screen.getByRole('button', { name: /add member/i }));
    expect(mockAddMember).toHaveBeenCalled();

    await userEvent.click(await screen.findByRole('button', { name: /make primary/i }));
    expect(mockSetPrimary).toHaveBeenCalled();

    // Remove member — ConfirmModal
    await userEvent.click(await screen.findByRole('button', { name: /remove/i }));
    const removeCofirmBtn = await screen.findByRole('button', { name: /^confirm$/i });
    await userEvent.click(removeCofirmBtn);
    expect(mockRemoveMember).toHaveBeenCalled();

    // Loans: switch tab, create loan, approve/reject/cancel pending
    await userEvent.click(screen.getAllByRole('button', { name: /^loans$/i })[0]);
    const requestBtn = screen.getByRole('button', { name: /request loan/i });

    await userEvent.type(screen.getAllByPlaceholderText(/user id/i)[0], '2');
    const selects = screen.getAllByRole('combobox');
    // In Loans tab, the from/to selects are the last 2 comboboxes.
    await userEvent.selectOptions(selects[selects.length - 2], '10');
    await userEvent.selectOptions(selects[selects.length - 1], '10');

    const dateInputs = screen.getAllByDisplayValue('');
    const loanDateInputs = dateInputs.filter(
      (el): el is HTMLInputElement =>
        el instanceof HTMLInputElement && el.type === 'date'
    );
    expect(loanDateInputs.length).toBeGreaterThanOrEqual(2);
    await userEvent.type(loanDateInputs[0], '2026-04-01');
    await userEvent.type(loanDateInputs[1], '2026-04-02');

    await userEvent.click(requestBtn);
    expect(mockCreateLoan).toHaveBeenCalled();

    await userEvent.click(await screen.findByRole('button', { name: /approve/i }));
    expect(mockApproveLoan).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: /reject/i }));
    expect(mockRejectLoan).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: /cancel/i }));
    expect(mockCancelLoan).toHaveBeenCalled();
  });

  // #561: OrgChart reads the hierarchy from its own key, orgKeys.tree, which used
  // to be left stale. Every org key shares the prefix invalidated here.
  it("invalidates every org query, OrgChart's tree included, when a unit is created", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invalidateSpy = jest.spyOn(client, 'invalidateQueries');

    rtlRender(
      <QueryClientProvider client={client}>
        <OrgManagement />
      </QueryClientProvider>
    );
    expect(await screen.findByRole('heading', { name: /^organization$/i })).toBeInTheDocument();

    await createUnit('ICU');

    await waitFor(() => expect(mockCreateUnit).toHaveBeenCalled());
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: orgKeys.all }));
  });
});
