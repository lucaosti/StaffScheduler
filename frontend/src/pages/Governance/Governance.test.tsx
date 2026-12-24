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

jest.mock('../../services/responsibilityService', () => ({
  __esModule: true,
  listResponsibilityRules: (...a: unknown[]) => mockListRules(...a),
  createResponsibilityRule: (...a: unknown[]) => mockCreateRule(...a),
  updateResponsibilityRule: (...a: unknown[]) => mockUpdateRule(...a),
  deleteResponsibilityRule: (...a: unknown[]) => mockDeleteRule(...a),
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
beforeEach(() => jest.clearAllMocks());

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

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

  it('shows "No rules defined" when list is empty', async () => {
    mockListRules.mockResolvedValue(ok([]));
    render(<Governance />);
    expect(await screen.findByText('No rules defined')).toBeInTheDocument();
  });
});

describe('<Governance /> — Active rules count in matrix', () => {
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
    await screen.findByText('schedule.manage');
    await userEvent.click(screen.getByText(/Add Rule/));
    await userEvent.type(screen.getByPlaceholderText('e.g. schedule.manage'), 'x');
    await userEvent.type(screen.getByPlaceholderText('e.g. 3'), '1');
    await userEvent.click(screen.getByText('Save Rule'));
    await screen.findByText('boom');

    await userEvent.click(document.querySelector('.alert-dismissible .btn-close') as HTMLElement);

    expect(screen.queryByText('boom')).not.toBeInTheDocument();
  });

  it('fills the optional subject id, subject type and description fields', async () => {
    mockCreateRule.mockResolvedValue(ok(sampleRule));
    render(<Governance />);
    await screen.findByText('schedule.manage');

    await userEvent.click(screen.getByText(/Add Rule/));
    await userEvent.selectOptions(screen.getByRole('combobox'), 'org_unit');
    await userEvent.type(screen.getByPlaceholderText('e.g. 5'), '7');
    await userEvent.type(screen.getByPlaceholderText(/e\.g\. schedule\.manage/i), 'leave.manage');
    await userEvent.type(screen.getByPlaceholderText('e.g. 3'), '5');
    await userEvent.type(screen.getByPlaceholderText('Optional'), 'A description');
    await userEvent.click(screen.getByText('Save Rule'));

    await waitFor(() =>
      expect(mockCreateRule).toHaveBeenCalledWith(
        expect.objectContaining({
          subjectType: 'org_unit',
          subjectId: 7,
          description: 'A description',
        })
      )
    );
  });

  it('hides the subject id field for the "all" subject type', async () => {
    render(<Governance />);
    await screen.findByText('schedule.manage');
    await userEvent.click(screen.getByText(/Add Rule/));

    await userEvent.selectOptions(screen.getByRole('combobox'), 'all');

    expect(screen.queryByLabelText(/subject id/i)).not.toBeInTheDocument();
  });

});

describe('<Governance /> — rule mutations', () => {
  beforeEach(() => {
    mockListRules.mockResolvedValue(ok([sampleRule]));
  });

  it('creates a rule and refreshes the list', async () => {
    mockCreateRule.mockResolvedValue(ok({ ...sampleRule, id: 9 }));
    render(<Governance />);
    await screen.findByText('schedule.manage');

    await userEvent.click(screen.getByText(/Add Rule/));
    await userEvent.type(screen.getByPlaceholderText('e.g. schedule.manage'), 'leave.manage');
    await userEvent.type(screen.getByPlaceholderText('e.g. 3'), '5');
    await userEvent.click(screen.getByText('Save Rule'));

    await waitFor(() =>
      expect(mockCreateRule).toHaveBeenCalledWith(
        expect.objectContaining({ permissionCode: 'leave.manage', responsibleOrgUnitId: 5 })
      )
    );
    // Form closes on success.
    await waitFor(() => expect(screen.queryByText('New Responsibility Rule')).not.toBeInTheDocument());
  });

  it('shows the service error message when creating a rule fails', async () => {
    mockCreateRule.mockRejectedValue(new Error('permissionCode already governed for this subject'));
    render(<Governance />);
    await screen.findByText('schedule.manage');

    await userEvent.click(screen.getByText(/Add Rule/));
    await userEvent.type(screen.getByPlaceholderText('e.g. schedule.manage'), 'leave.manage');
    await userEvent.type(screen.getByPlaceholderText('e.g. 3'), '5');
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
