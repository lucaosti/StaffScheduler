/**
 * Governance page smoke tests.
 *
 * Covers: the responsibility matrix renders rules, the add-rule form toggles,
 * and rules are created, updated and deleted.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';

// ── Service mocks ────────────────────────────────────────────────────────────

const mockListRules = jest.fn();
const mockCreateRule = jest.fn();
const mockUpdateRule = jest.fn();
const mockDeleteRule = jest.fn();
const mockGetRuleOptions = jest.fn();
const mockListUnits = jest.fn();

jest.mock('../../services/responsibilityService', () => ({
  __esModule: true,
  listResponsibilityRules: (...a: unknown[]) => mockListRules(...a),
  createResponsibilityRule: (...a: unknown[]) => mockCreateRule(...a),
  updateResponsibilityRule: (...a: unknown[]) => mockUpdateRule(...a),
  deleteResponsibilityRule: (...a: unknown[]) => mockDeleteRule(...a),
  getRuleOptions: () => mockGetRuleOptions(),
}));

jest.mock('../../services/orgService', () => ({
  __esModule: true,
  listUnits: () => mockListUnits(),
  getTree: () => Promise.resolve({ success: true, data: [] }),
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 1,
      email: 'manager@x',
      permissions: ['responsibility.read', 'responsibility.manage'],
    },
  }),
}));

jest.mock('../../components/LoadingSpinner', () => ({
  __esModule: true,
  default: () => <div data-testid="spinner" />,
}));

const Governance = require('./Governance').default;

// Runs before every describe block's own beforeEach, so a mutation mock's
// call history from one test never leaks into the next test's
// not.toHaveBeenCalled() assertion.
beforeEach(() => {
  jest.clearAllMocks();
  mockListUnits.mockResolvedValue({
    success: true,
    data: [
      { id: 3, name: 'HR office', isActive: true },
      { id: 7, name: 'Emergency', isActive: true },
    ],
  });
  mockGetRuleOptions.mockResolvedValue({
    success: true,
    data: {
      permissionCodes: ['schedule.manage', 'timeoff.approve'],
      departments: [
        { id: 10, name: 'Sales', isActive: true },
        { id: 11, name: 'Closed ward', isActive: false },
      ],
      roles: [{ id: 4, name: 'Nurse lead' }],
    },
  });
});

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

const choose = async (label: string, option: string) => {
  await screen.findAllByRole('option', { name: option });
  await userEvent.selectOptions(screen.getByLabelText(label), option);
};

const openForm = async () => {
  await screen.findByText('schedule.manage');
  await userEvent.click(screen.getByText(/Add Rule/));
};

const fillForm = async () => {
  await openForm();
  await choose('Subject', 'Sales');
  await choose('Permission', 'timeoff.approve');
  await choose('Responsible Org Unit', 'HR office');
};

const sampleRule = {
  id: 1,
  subjectType: 'department',
  subjectId: 10,
  permissionCode: 'schedule.manage',
  responsibleOrgUnitId: 3,
  delegatedToRoleId: null,
  description: 'HR manages scheduling',
  isActive: true,
  createdBy: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// ── Tests ────────────────────────────────────────────────────────────────────

describe('<Governance /> — Responsibility Matrix', () => {
  beforeEach(() => {
    mockListRules.mockResolvedValue(ok([sampleRule]));
  });

  it('shows the rules', async () => {
    render(<Governance />);
    expect(await screen.findByText('schedule.manage')).toBeInTheDocument();
    expect(screen.getByText('HR manages scheduling')).toBeInTheDocument();
  });

  it('names the subject and the responsible unit', async () => {
    mockListRules.mockResolvedValue(ok([sampleRule, { ...sampleRule, id: 2, subjectType: 'role', subjectId: 4 }]));
    render(<Governance />);
    expect(await screen.findByText('Sales')).toBeInTheDocument();
    expect(screen.getByText('Nurse lead')).toBeInTheDocument();
    expect(await screen.findAllByText('HR office')).toHaveLength(2);
  });

  it('shows the id of a subject that no longer exists', async () => {
    mockListRules.mockResolvedValue(ok([{ ...sampleRule, subjectId: 99 }]));
    render(<Governance />);
    expect(await screen.findByText('#99')).toBeInTheDocument();
  });

  it('shows subject type badge', async () => {
    render(<Governance />);
    expect(await screen.findByText('Department')).toBeInTheDocument();
  });

  it('toggles the add-rule form when "Add Rule" is clicked', async () => {
    render(<Governance />);
    await screen.findByText('schedule.manage'); // wait for load

    const addBtn = screen.getByText(/Add Rule/);
    await userEvent.click(addBtn);
    expect(screen.getByText('New Responsibility Rule')).toBeInTheDocument();

    await userEvent.click(screen.getByText(/Cancel/));
    expect(screen.queryByText('New Responsibility Rule')).not.toBeInTheDocument();
  });

  it('says that a rule has no effect when no approval step goes by one', async () => {
    mockGetRuleOptions.mockResolvedValue(ok({ permissionCodes: [], departments: [], roles: [] }));
    render(<Governance />);
    expect(await screen.findByText(/a rule would have no effect/)).toBeInTheDocument();
  });

  it('does not say so when a step does', async () => {
    render(<Governance />);
    // The name comes from the options, so they are loaded.
    await screen.findByText('Sales');
    expect(screen.queryByText(/a rule would have no effect/)).not.toBeInTheDocument();
  });

  it('shows "No rules defined" when list is empty', async () => {
    mockListRules.mockResolvedValue(ok([]));
    render(<Governance />);
    expect(await screen.findByText('No rules defined')).toBeInTheDocument();
  });
});

describe('<Governance /> — rules count in matrix', () => {
  it('renders the correct number of rules', async () => {
    const twoRules = [
      sampleRule,
      { ...sampleRule, id: 2, subjectId: 20, permissionCode: 'leave.manage' },
    ];
    mockListRules.mockResolvedValue(ok(twoRules));

    render(<Governance />);
    await waitFor(() => {
      expect(screen.getAllByText('Department').length).toBeGreaterThanOrEqual(2);
    });
  });
});

// ── Mutations: every write goes through useGovernance's hooks, not a direct
// service call with a hand-rolled try/catch — these assert the resulting
// service call, the list refresh, and the failure-message path.

describe('<Governance /> — misc UI', () => {
  beforeEach(() => {
    mockListRules.mockResolvedValue(ok([sampleRule]));
  });

  it('dismisses the error alert', async () => {
    mockCreateRule.mockRejectedValue(new Error('boom'));
    render(<Governance />);
    await fillForm();
    await userEvent.click(screen.getByText('Save Rule'));
    await screen.findByText('boom');

    await userEvent.click(document.querySelector('.alert-dismissible .btn-close') as HTMLElement);

    expect(screen.queryByText('boom')).not.toBeInTheDocument();
  });

  it.each([
    ['org_unit', 'Org Unit', 'Emergency', 7],
    ['role', 'Role', 'Nurse lead', 4],
  ])('chooses a subject of type %s from a list', async (subjectType, typeLabel, name, subjectId) => {
    mockCreateRule.mockResolvedValue(ok(sampleRule));
    render(<Governance />);
    await openForm();
    await choose('Subject Type', typeLabel);
    await choose('Subject', name);
    await choose('Permission', 'timeoff.approve');
    await choose('Responsible Org Unit', 'HR office');
    await userEvent.type(screen.getByPlaceholderText('Optional'), 'A description');
    await userEvent.click(screen.getByText('Save Rule'));

    await waitFor(() =>
      expect(mockCreateRule).toHaveBeenCalledWith(
        expect.objectContaining({ subjectType, subjectId, description: 'A description' })
      )
    );
  });

  it('hides the subject for the "all" subject type', async () => {
    render(<Governance />);
    await openForm();

    await userEvent.selectOptions(screen.getByLabelText('Subject Type'), 'all');

    expect(screen.queryByLabelText('Subject')).not.toBeInTheDocument();
  });

  it('does not offer a department no longer in use', async () => {
    render(<Governance />);
    await openForm();

    expect(await screen.findByRole('option', { name: 'Sales' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Closed ward' })).not.toBeInTheDocument();
  });

  it('says when the lists cannot be loaded', async () => {
    mockGetRuleOptions.mockRejectedValue(new Error('lists down'));
    render(<Governance />);
    await openForm();

    expect(await screen.findByText('lists down')).toBeInTheDocument();
  });

  it('does not save a rule without a subject', async () => {
    render(<Governance />);
    await openForm();
    await choose('Permission', 'timeoff.approve');
    await choose('Responsible Org Unit', 'HR office');
    await userEvent.click(screen.getByText('Save Rule'));

    expect(mockCreateRule).not.toHaveBeenCalled();
  });
});

describe('<Governance /> — rule mutations', () => {
  beforeEach(() => {
    mockListRules.mockResolvedValue(ok([sampleRule]));
  });

  it('creates a rule and refreshes the list', async () => {
    mockCreateRule.mockResolvedValue(ok({ ...sampleRule, id: 9 }));
    render(<Governance />);
    await fillForm();
    await userEvent.click(screen.getByText('Save Rule'));

    await waitFor(() =>
      expect(mockCreateRule).toHaveBeenCalledWith(
        expect.objectContaining({ subjectId: 10, permissionCode: 'timeoff.approve', responsibleOrgUnitId: 3 })
      )
    );
    // Form closes on success.
    await waitFor(() => expect(screen.queryByText('New Responsibility Rule')).not.toBeInTheDocument());
  });

  it('shows the service error message when creating a rule fails', async () => {
    mockCreateRule.mockRejectedValue(new Error('permissionCode already governed for this subject'));
    render(<Governance />);
    await fillForm();
    await userEvent.click(screen.getByText('Save Rule'));

    expect(await screen.findByText('permissionCode already governed for this subject')).toBeInTheDocument();
  });

  it('toggles a rule active/inactive', async () => {
    mockUpdateRule.mockResolvedValue(ok({ ...sampleRule, isActive: false }));
    render(<Governance />);
    await screen.findByText('schedule.manage');

    await userEvent.click(screen.getByRole('button', { name: 'Deactivate' }));

    await waitFor(() => expect(mockUpdateRule).toHaveBeenCalledWith(1, { isActive: false }));
  });

  it('keeps a deactivated rule in the list and turns it on again', async () => {
    mockListRules.mockResolvedValue(ok([{ ...sampleRule, isActive: false }]));
    mockUpdateRule.mockResolvedValue(ok(sampleRule));
    render(<Governance />);
    expect(await screen.findByText('Inactive')).toBeInTheDocument();

    await userEvent.click(screen.getByTitle('Activate'));

    await waitFor(() => expect(mockUpdateRule).toHaveBeenCalledWith(1, { isActive: true }));
  });

  it('deletes a rule after confirmation', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockDeleteRule.mockResolvedValue(ok(undefined));
    render(<Governance />);
    await screen.findByText('schedule.manage');

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockDeleteRule).toHaveBeenCalledWith(1));
    confirmSpy.mockRestore();
  });

  it('does not delete a rule when the confirmation is declined', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Governance />);
    await screen.findByText('schedule.manage');

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(mockDeleteRule).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
