import { act, screen, within, render as rtlRender, waitFor } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { orgKeys } from '../../hooks/useOrg';
import i18n from '../../i18n';

const mockListUnits = jest.fn();
const mockGetTree = jest.fn();
const mockCreateUnit = jest.fn();
const mockDeleteUnit = jest.fn();

const mockListMembers = jest.fn();
const mockAddMember = jest.fn();
const mockSetPrimary = jest.fn();
const mockRemoveMember = jest.fn();

const mockListHolidays = jest.fn();
const mockAddHoliday = jest.fn();
const mockRemoveHoliday = jest.fn();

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
  listHolidays: (...args: unknown[]) => mockListHolidays(...args),
  addHoliday: (...args: unknown[]) => mockAddHoliday(...args),
  removeHoliday: (...args: unknown[]) => mockRemoveHoliday(...args),
  listLoans: (...args: unknown[]) => mockListLoans(...args),
  createLoan: (...args: unknown[]) => mockCreateLoan(...args),
  approveLoan: (...args: unknown[]) => mockApproveLoan(...args),
  rejectLoan: (...args: unknown[]) => mockRejectLoan(...args),
  cancelLoan: (...args: unknown[]) => mockCancelLoan(...args),
}));

jest.mock('../../services/employeeService', () => ({
  __esModule: true,
  getEmployees: () =>
    Promise.resolve({
      success: true,
      data: [
        { id: 2, firstName: 'Ada', lastName: 'Lovelace', isActive: true },
        { id: 3, firstName: 'Grace', lastName: 'Hopper', isActive: true },
      ],
    }),
}));

const ALL_CODES = ['org_unit.read', 'org_unit.manage', 'employee.manage', 'loan.request', 'loan.approve'];
let mockPermissions = ALL_CODES;
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, email: 'admin@x', permissions: mockPermissions } }),
}));

let mockModules: string[] = [];
jest.mock('../../services/moduleService', () => ({
  listEnabledModules: () => Promise.resolve({ success: true, data: mockModules }),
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
    mockPermissions = ALL_CODES;
    mockModules = ['loans'];
    mockListUnits.mockResolvedValue(ok([
      { id: 10, name: 'ER', parentId: null, managerUserId: 1 },
      { id: 11, name: 'Surgery', parentId: null, managerUserId: 1 },
    ]));
    mockGetTree.mockResolvedValue(ok([{ id: 10, name: 'ER', managerUserId: 1, children: [], isActive: true }]));
    mockListLoans.mockResolvedValue(
      ok([
        {
          id: 50,
          userId: 2,
          userName: 'Ada Lovelace',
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
        { id: 1, userId: 2, userName: 'Ada Lovelace', orgUnitId: 10, isPrimary: false, roleInUnit: 'member', assignedAt: 'x' },
      ])
    );

    mockListHolidays.mockResolvedValue(
      ok([
        { id: 1, orgUnitId: 10, orgUnitName: 'ER', date: '2033-12-26', name: 'Boxing Day' },
        { id: 2, orgUnitId: 9, orgUnitName: 'Hospital', date: '2033-12-25', name: 'Christmas' },
      ])
    );
    mockAddHoliday.mockReset().mockResolvedValue(ok({ id: 3 }));
    mockRemoveHoliday.mockReset().mockResolvedValue(ok(null));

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

  afterEach(async () => {
    await i18n.changeLanguage('en');
    jest.restoreAllMocks();
  });

  it('has no loans tab and asks for no loans while the module is off', async () => {
    mockModules = [];
    mockListLoans.mockClear();
    render(<OrgManagement />);
    expect(await screen.findByRole('button', { name: 'Departments' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /loans/i })).not.toBeInTheDocument();
    expect(mockListLoans).not.toHaveBeenCalled();
  });

  const openHolidays = async () => {
    render(<OrgManagement />);
    await userEvent.click(await screen.findByRole('button', { name: 'Public holidays' }));
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), '10');
    await screen.findByText('Boxing Day');
  };

  it('adds and removes the public holidays of a unit, not those it takes from above', async () => {
    await openHolidays();
    expect(mockListHolidays).toHaveBeenCalledWith(10);
    expect(within(screen.getByRole('row', { name: /Christmas/ })).queryByRole('button')).not.toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Date'), '2033-05-01');
    await userEvent.type(screen.getByLabelText('Name'), 'Labour Day');
    await userEvent.click(screen.getByRole('button', { name: 'Add holiday' }));
    await waitFor(() => expect(mockAddHoliday).toHaveBeenCalledWith(10, { date: '2033-05-01', name: 'Labour Day' }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue(''));

    await userEvent.click(screen.getByRole('button', { name: 'Delete Boxing Day, 2033-12-26' }));
    await waitFor(() => expect(mockRemoveHoliday).toHaveBeenCalledWith(1));
  });

  it('says why a holiday is refused', async () => {
    mockAddHoliday.mockRejectedValue(new Error('A record with the same values already exists'));
    await openHolidays();
    await userEvent.type(screen.getByLabelText('Date'), '2033-12-26');
    await userEvent.type(screen.getByLabelText('Name'), 'Again');
    await userEvent.click(screen.getByRole('button', { name: 'Add holiday' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A record with the same values already exists');
  });

  it('only shows the holidays without org_unit.manage', async () => {
    mockPermissions = ['org_unit.read'];
    await openHolidays();
    expect(screen.queryByRole('button', { name: /holiday$|^Delete/ })).not.toBeInTheDocument();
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
    expect(await screen.findByRole('cell', { name: 'Ada Lovelace' })).toBeInTheDocument();
    await screen.findByRole('option', { name: 'Grace Hopper' });
    await userEvent.selectOptions(screen.getByLabelText('Person'), 'Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: /add member/i }));
    expect(mockAddMember).toHaveBeenCalledWith(10, 3, false);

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

    expect(screen.getByRole('cell', { name: 'Ada Lovelace' })).toBeInTheDocument();
    await screen.findByRole('option', { name: 'Ada Lovelace' });
    await userEvent.selectOptions(screen.getByLabelText('Person'), 'Ada Lovelace');
    await userEvent.selectOptions(screen.getByLabelText('Lending unit'), 'ER');
    await userEvent.selectOptions(screen.getByLabelText('Borrowing unit'), 'Surgery');
    await userEvent.type(screen.getByLabelText('First day'), '2026-04-01');
    await userEvent.type(screen.getByLabelText('Last day'), '2026-04-02');

    await userEvent.click(requestBtn);
    expect(mockCreateLoan).toHaveBeenCalledWith(expect.objectContaining({
      userId: 2, fromOrgUnitId: 10, toOrgUnitId: 11, startDate: '2026-04-01', endDate: '2026-04-02',
    }));

    await userEvent.click(await screen.findByRole('button', { name: /approve/i }));
    expect(mockApproveLoan).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: /reject/i }));
    expect(mockRejectLoan).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: /cancel/i }));
    expect(mockCancelLoan).toHaveBeenCalled();
  });

  it('names the units of a loan, and its status in the language of the reader', async () => {
    mockListLoans.mockResolvedValue(ok([
      { id: 53, userId: 2, requestedBy: 9, fromOrgUnitId: 10, toOrgUnitId: 99, startDate: '2026-04-01', endDate: '2026-04-02', status: 'cancelled' },
    ]));
    render(<OrgManagement />);

    await userEvent.click(await screen.findByRole('button', { name: 'Loans' }));
    // A unit that is gone keeps its number, as a person does.
    expect(screen.getByRole('cell', { name: 'ER → #99' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'cancelled' })).toBeInTheDocument();
    await act(() => i18n.changeLanguage('it'));
    expect(screen.getByRole('cell', { name: 'annullato' })).toBeInTheDocument();
  });

  it('ends an approved loan that is not over yet', async () => {
    const loan = { userId: 2, requestedBy: 9, fromOrgUnitId: 10, toOrgUnitId: 10, startDate: '2026-04-01', status: 'approved' };
    mockListLoans.mockResolvedValue(
      ok([{ ...loan, id: 51, endDate: '2026-04-02' }, { ...loan, id: 52, endDate: '2099-04-02' }])
    );
    render(<OrgManagement />);

    await userEvent.click(await screen.findByRole('button', { name: 'Loans' }));
    await userEvent.click(await screen.findByRole('button', { name: 'End loan' }));

    expect(mockCancelLoan).toHaveBeenCalledWith(52);
  });

  it.each([
    ['tree', 'New unit', 'org_unit.manage'],
    ['members', 'Add member', 'employee.manage'],
    ['members', 'Make primary', 'employee.manage'],
    ['members', 'Remove', 'employee.manage'],
    ['loans', 'Request loan', 'loan.request'],
    ['loans', 'Approve', 'loan.approve'],
    ['loans', 'Reject', 'loan.approve'],
  ])('on the %s tab offers "%s" only to holders of %s', async (tab, button, code) => {
    const openTab = async (permissions: string[]) => {
      mockPermissions = permissions;
      const view = render(<OrgManagement />);
      if (tab === 'members') {
        await userEvent.click((await screen.findAllByRole('button', { name: 'Members' }))[0]);
        await userEvent.selectOptions(screen.getByRole('combobox'), '10');
      }
      if (tab === 'loans') await userEvent.click(await screen.findByRole('button', { name: 'Loans' }));
      await screen.findByRole('table');
      return view;
    };
    const name = new RegExp(`^${button}$`, 'i');

    const { unmount } = await openTab(ALL_CODES.filter((c) => c !== code));
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    unmount();

    await openTab(['org_unit.read', code]);
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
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
