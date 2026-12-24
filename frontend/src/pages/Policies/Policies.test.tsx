import { screen, within } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';

const mockListPolicies = jest.fn();
const mockCreatePolicy = jest.fn();
const mockUpdatePolicy = jest.fn();
const mockDeletePolicy = jest.fn();
const mockListExceptions = jest.fn();
const mockCreateException = jest.fn();
const mockApproveException = jest.fn();
const mockRejectException = jest.fn();
const mockCancelException = jest.fn();
const mockListPresets = jest.fn();
const mockApplyPreset = jest.fn();

jest.mock('../../services/policyService', () => ({
  __esModule: true,
  listPolicies: (...args: unknown[]) => mockListPolicies(...args),
  createPolicy: (...args: unknown[]) => mockCreatePolicy(...args),
  updatePolicy: (...args: unknown[]) => mockUpdatePolicy(...args),
  deletePolicy: (...args: unknown[]) => mockDeletePolicy(...args),
  listExceptions: (...args: unknown[]) => mockListExceptions(...args),
  createException: (...args: unknown[]) => mockCreateException(...args),
  approveException: (...args: unknown[]) => mockApproveException(...args),
  rejectException: (...args: unknown[]) => mockRejectException(...args),
  cancelException: (...args: unknown[]) => mockCancelException(...args),
  listPresets: (...args: unknown[]) => mockListPresets(...args),
  applyPreset: (...args: unknown[]) => mockApplyPreset(...args),
}));

const mockGetEmployees = jest.fn();
jest.mock('../../services/employeeService', () => ({
  getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
}));

const mockGetShifts = jest.fn();
jest.mock('../../services/shiftService', () => ({
  getShifts: (...args: unknown[]) => mockGetShifts(...args),
}));

const ALL_CODES = ['policy.read', 'policy.manage', 'policy.approve', 'assignment.manage'];
let mockPermissions = ALL_CODES;
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, email: 'admin@x', permissions: mockPermissions } }),
}));

let mockModules: string[] = [];
jest.mock('../../services/moduleService', () => ({
  listEnabledModules: () => Promise.resolve({ success: true, data: mockModules }),
}));

const Policies = require('./Policies').default;

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

describe('<Policies />', () => {
  beforeEach(() => {
    mockPermissions = ALL_CODES;
    mockModules = ['policy_exceptions'];
    mockListPolicies.mockResolvedValue(
      ok([
        {
          id: 1,
          scopeType: 'global',
          scopeId: null,
          policyKey: 'manual_assignment_locked',
          policyValue: {},
          description: 'Lock',
          isActive: true,
          imposedByUserId: 1,
          imposedByName: 'Ada Admin',
          createdAt: 'x',
        },
      ])
    );
    mockListExceptions.mockResolvedValue(
      ok([
        {
          id: 10,
          policyId: 1,
          policyKey: 'manual_assignment_locked',
          targetType: 'shift_assignment',
          targetId: 123,
          shift: { date: '2026-03-09', startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Emergency' },
          userId: 5,
          userName: 'Eve Colleague',
          status: 'pending',
          requestedByUserId: 1,
          requestedByName: 'Ada Admin',
          createdAt: 'x',
        },
      ])
    );

    mockGetEmployees.mockResolvedValue(
      ok([
        { id: 1, firstName: 'Ada', lastName: 'Admin', isActive: true },
        { id: 5, firstName: 'Eve', lastName: 'Colleague', isActive: true },
      ])
    );
    mockGetShifts.mockResolvedValue(
      ok([{ id: 123, startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Emergency' }])
    );
    mockCreatePolicy.mockResolvedValue(ok({ id: 2 }));
    mockUpdatePolicy.mockResolvedValue(ok({ id: 1 }));
    mockDeletePolicy.mockResolvedValue(ok(undefined));
    mockCreateException.mockResolvedValue(ok({ id: 99 }));
    mockApproveException.mockResolvedValue(ok({ id: 10 }));
    mockRejectException.mockResolvedValue(ok({ id: 10 }));
    mockCancelException.mockResolvedValue(ok({ id: 10 }));
    mockListPresets.mockResolvedValue(
      ok([
        {
          key: 'eu_working_time_directive',
          name: 'EU Working Time Directive',
          description: 'Baseline rest and weekly-hours limits.',
          rules: [{ policyKey: 'min_rest_hours', policyValue: { hours: 11 }, description: 'x' }],
        },
      ])
    );
    mockApplyPreset.mockResolvedValue(ok([{ id: 1 }]));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates policy, toggles active, deletes, and creates & acts on exceptions', async () => {
    render(<Policies />);
    expect(await screen.findByRole('heading', { name: /policies/i })).toBeInTheDocument();
    // Wait for the policy list / form to appear (loading must be done first)
    expect(await screen.findByLabelText('Key')).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Key'), 'max_hours_week');
    await userEvent.type(screen.getByLabelText('Value'), '45');
    await userEvent.click(screen.getByRole('button', { name: /^add$/i }));
    expect(mockCreatePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: 'max_hours_week', policyValue: { hours: 45 }, description: null })
    );

    // Toggle active
    await userEvent.click(await screen.findByRole('button', { name: /deactivate/i }));
    expect(mockUpdatePolicy).toHaveBeenCalled();

    // Delete policy — now uses ConfirmModal
    await userEvent.click(await screen.findByRole('button', { name: /^delete$/i }));
    const confirmBtn = await screen.findByRole('button', { name: /^confirm$/i });
    await userEvent.click(confirmBtn);
    expect(mockDeletePolicy).toHaveBeenCalled();

    // Exceptions tab + create exception + approve/reject/cancel
    await userEvent.click(screen.getByRole('button', { name: /exceptions/i }));
    await userEvent.selectOptions(screen.getByLabelText('Policy'), '1');
    await userEvent.selectOptions(screen.getByLabelText('Shift'), await screen.findByRole('option', { name: '09:00–17:00 — Emergency' }));
    await userEvent.type(screen.getByPlaceholderText(/^reason$/i), 'because');
    await userEvent.click(screen.getByRole('button', { name: /^request$/i }));
    expect(mockCreateException).toHaveBeenLastCalledWith({ policyId: 1, shiftId: 123, userId: 1, reason: 'because' });

    await userEvent.click(await screen.findByRole('button', { name: /approve/i }));
    expect(mockApproveException).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: /reject/i }));
    expect(mockRejectException).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: /cancel/i }));
    expect(mockCancelException).toHaveBeenCalled();
  });

  it('keeps the form of a policy the server refused, and says why', async () => {
    mockCreatePolicy.mockRejectedValue(new Error('Not allowed'));
    render(<Policies />);
    await userEvent.selectOptions(await screen.findByLabelText('Key'), 'max_hours_week');
    await userEvent.type(screen.getByLabelText('Value'), '45');
    await userEvent.click(screen.getByRole('button', { name: /^add$/i }));

    expect(await screen.findByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByLabelText('Value')).toHaveValue(45);
  });

  it('files an exception for the colleague picked', async () => {
    render(<Policies />);
    await userEvent.click(await screen.findByRole('button', { name: /exceptions/i }));
    await screen.findByRole('option', { name: 'Eve Colleague' });
    expect(screen.queryByRole('option', { name: 'Ada Admin' })).not.toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Policy'), '1');
    await userEvent.selectOptions(screen.getByLabelText('Person'), '5');
    await userEvent.selectOptions(screen.getByLabelText('Shift'), await screen.findByRole('option', { name: '09:00–17:00 — Emergency' }));
    await userEvent.click(screen.getByRole('button', { name: /^request$/i }));
    expect(mockCreateException).toHaveBeenLastCalledWith(expect.objectContaining({ shiftId: 123, userId: 5 }));
  });

  it('names the policy, the shift and the people of each request', async () => {
    render(<Policies />);
    await userEvent.click(await screen.findByRole('button', { name: /exceptions/i }));
    expect(
      await screen.findByRole('row', { name: /^No manual assignment .*2026 09:00–17:00 — Emergency Eve Colleague Ada Admin / })
    ).toBeInTheDocument();
  });

  it('offers only the active policies that can have an exception', async () => {
    const policy = { scopeType: 'global', scopeId: null, policyValue: {}, description: null, isActive: true, imposedByUserId: 1, imposedByName: 'Ada Admin', createdAt: 'x' };
    mockListPolicies.mockResolvedValue(
      ok([
        { ...policy, id: 1, policyKey: 'manual_assignment_locked' },
        { ...policy, id: 2, policyKey: 'skill_required', scopeType: 'schedule', scopeId: 7, scopeName: 'March' },
        { ...policy, id: 3, policyKey: 'min_rest_hours' },
        { ...policy, id: 4, policyKey: 'manual_assignment_locked', isActive: false },
      ])
    );
    render(<Policies />);
    await userEvent.click(await screen.findByRole('button', { name: /exceptions/i }));
    const offered = within(screen.getByLabelText('Policy')).getAllByRole('option') as HTMLOptionElement[];
    expect(offered.map((o) => o.value)).toEqual(['', '1', '2']);
    expect(offered.map((o) => o.text).slice(1)).toEqual([
      'No manual assignment (Global, owner Ada Admin)',
      'Required skills (Schedule: March, owner Ada Admin)',
    ]);
  });

  it.each([
    ['Policies', 'Add', 'policy.manage'],
    ['Policies', 'Load', 'policy.manage'],
    ['Policies', 'Deactivate', 'policy.manage'],
    ['Policies', 'Delete', 'policy.manage'],
    ['Exceptions', 'Approve', 'policy.approve'],
    ['Exceptions', 'Reject', 'policy.approve'],
  ])('on the %s tab offers "%s" only to holders of %s', async (tab, button, code) => {
    const openTab = async (permissions: string[]) => {
      mockPermissions = permissions;
      const view = render(<Policies />);
      await userEvent.click(await screen.findByRole('button', { name: tab }));
      await screen.findByRole('table');
      return view;
    };

    const { unmount } = await openTab(ALL_CODES.filter((c) => c !== code));
    expect(screen.queryByRole('button', { name: button })).not.toBeInTheDocument();
    unmount();

    await openTab(['policy.read', code]);
    expect(screen.getByRole('button', { name: button })).toBeInTheDocument();
  });

  it('has no exceptions tab and asks for no exceptions while the module is off', async () => {
    mockModules = [];
    mockListExceptions.mockClear();
    render(<Policies />);
    expect(await screen.findByRole('button', { name: /^policies$/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /exceptions/i })).not.toBeInTheDocument();
    expect(mockListExceptions).not.toHaveBeenCalled();
  });

  it('loads a compliance preset after confirmation', async () => {
    render(<Policies />);
    await screen.findByLabelText('Key');

    await userEvent.selectOptions(
      screen.getByLabelText(/load compliance preset/i),
      'eu_working_time_directive'
    );
    await userEvent.click(screen.getByRole('button', { name: /^load$/i }));

    const confirmBtn = await screen.findByRole('button', { name: /^confirm$/i });
    await userEvent.click(confirmBtn);

    expect(mockApplyPreset).toHaveBeenCalledWith('eu_working_time_directive');
  });
});
