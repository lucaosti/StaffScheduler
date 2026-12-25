/**
 * Tests for ApprovalWorkflows admin page.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor, within } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import ApprovalWorkflows from './ApprovalWorkflows';

jest.mock('../../services/approvalWorkflowService', () => ({
  listWorkflows: jest.fn(),
  createWorkflow: jest.fn(),
  updateWorkflow: jest.fn(),
  deleteWorkflow: jest.fn(),
}));

jest.mock('../../services/employeeService', () => ({ getEmployees: jest.fn() }));
jest.mock('../../services/rbacService', () => ({ listRoles: jest.fn(), listPermissions: jest.fn() }));

const { getEmployees: mockGetEmployees } = jest.requireMock('../../services/employeeService') as { getEmployees: jest.Mock };
const { listRoles: mockListRoles, listPermissions: mockListPermissions } = jest.requireMock('../../services/rbacService') as {
  listRoles: jest.Mock;
  listPermissions: jest.Mock;
};

const {
  listWorkflows: mockListWorkflows,
  createWorkflow: mockCreateWorkflow,
  updateWorkflow: mockUpdateWorkflow,
  deleteWorkflow: mockDeleteWorkflow,
} = jest.requireMock('../../services/approvalWorkflowService') as {
  listWorkflows: jest.Mock;
  createWorkflow: jest.Mock;
  updateWorkflow: jest.Mock;
  deleteWorkflow: jest.Mock;
};

const WF_1 = {
  id: 1,
  changeType: 'TimeOff.Request',
  description: 'Time off approval chain',
  steps: [
    {
      id: 10,
      workflowId: 1,
      stepOrder: 1,
      approverScope: 'unit_manager',
      approverRoleId: null,
      approverUserId: null,
      autoApproveForOwner: false,
      escalateAfterHours: 48,
    },
  ],
  createdAt: '2024-01-10T08:00:00.000Z',
  updatedAt: '2024-01-10T08:00:00.000Z',
};

const WF_2 = {
  id: 2,
  changeType: 'ShiftSwap.Request',
  description: null,
  steps: [],
  createdAt: '2024-01-11T08:00:00.000Z',
  updatedAt: '2024-01-11T08:00:00.000Z',
};

beforeEach(() => {
  mockListWorkflows.mockResolvedValue({ success: true, data: [WF_1, WF_2] });
  mockCreateWorkflow.mockResolvedValue({ success: true, data: { ...WF_1, id: 3, changeType: 'Loan.Request' } });
  mockUpdateWorkflow.mockResolvedValue({ success: true, data: WF_1 });
  mockDeleteWorkflow.mockResolvedValue({ success: true });
  mockGetEmployees.mockResolvedValue({ success: true, data: [{ id: 7, firstName: 'Anna', lastName: 'Rossi', isActive: true }] });
  mockListRoles.mockResolvedValue({ success: true, data: [{ id: 2, name: 'Manager', isSystem: true }] });
  mockListPermissions.mockResolvedValue({
    success: true,
    data: ['timeoff.approve', 'loan.approve'].map((code) => ({ code, resource: '', action: '' })),
  });
});

afterEach(() => jest.clearAllMocks());

describe('<ApprovalWorkflows />', () => {
  it('renders the page heading', async () => {
    render(<ApprovalWorkflows />);
    expect(screen.getByRole('heading', { name: /approval workflows/i })).toBeInTheDocument();
  });

  it('shows workflows after loading', async () => {
    render(<ApprovalWorkflows />);
    expect(await screen.findByText('Time off')).toBeInTheDocument();
    expect(screen.getByText('Shift swap')).toBeInTheDocument();
  });

  it('shows "no workflows" when list is empty', async () => {
    mockListWorkflows.mockResolvedValue({ success: true, data: [] });
    render(<ApprovalWorkflows />);
    expect(await screen.findByText(/no approval workflows/i)).toBeInTheDocument();
  });

  it('shows error alert on load failure', async () => {
    mockListWorkflows.mockRejectedValue(new Error('Network error'));
    render(<ApprovalWorkflows />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/network error/i)).toBeInTheDocument();
  });

  it('shows New Workflow button', async () => {
    render(<ApprovalWorkflows />);
    expect(screen.getByRole('button', { name: /new workflow/i })).toBeInTheDocument();
  });

  it('opens create modal when New Workflow is clicked', async () => {
    render(<ApprovalWorkflows />);
    await userEvent.click(screen.getByRole('button', { name: /new workflow/i }));
    expect(screen.getByRole('dialog', { name: /new approval workflow/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/change type/i)).toBeInTheDocument();
  });

  it('closes modal when Cancel is clicked', async () => {
    render(<ApprovalWorkflows />);
    await userEvent.click(screen.getByRole('button', { name: /new workflow/i }));
    await userEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog', { name: /new approval workflow/i })).not.toBeInTheDocument();
  });

  it('shows validation error when Change Type is empty on save', async () => {
    render(<ApprovalWorkflows />);
    await userEvent.click(screen.getByRole('button', { name: /new workflow/i }));
    await userEvent.click(screen.getByRole('button', { name: /create workflow/i }));
    expect(screen.getByText(/change type is required/i)).toBeInTheDocument();
  });

  it('calls createWorkflow and reloads list on successful create', async () => {
    render(<ApprovalWorkflows />);
    await userEvent.click(screen.getByRole('button', { name: /new workflow/i }));

    const types = screen.getByLabelText(/change type/i);
    expect(within(types).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Choose a type', 'Time off', 'Loan to another unit', 'Shift swap', 'Policy exception',
    ]);
    await userEvent.selectOptions(types, 'Loan.Request');
    await userEvent.click(screen.getByRole('button', { name: /create workflow/i }));

    await waitFor(() => expect(mockCreateWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ changeType: 'Loan.Request' })
    ));
    await waitFor(() => expect(mockListWorkflows).toHaveBeenCalledTimes(2));
  });

  it('opens edit modal pre-filled with workflow data', async () => {
    render(<ApprovalWorkflows />);
    await screen.findByText('Time off');

    await userEvent.click(screen.getByRole('button', { name: /edit workflow time off/i }));

    const descInput = screen.getByLabelText(/description/i) as HTMLInputElement;
    expect(descInput.value).toBe('Time off approval chain');

    const types = screen.getByLabelText(/change type/i);
    expect(types).toBeDisabled();
    expect(types).toHaveValue('TimeOff.Request');
  });

  it('calls updateWorkflow on save in edit mode', async () => {
    render(<ApprovalWorkflows />);
    await screen.findByText('Time off');

    await userEvent.click(screen.getByRole('button', { name: /edit workflow time off/i }));
    await userEvent.click(screen.getByRole('button', { name: /save workflow/i }));

    await waitFor(() => expect(mockUpdateWorkflow).toHaveBeenCalledWith(
      1, expect.objectContaining({ description: 'Time off approval chain' })
    ));
  });

  it.each([
    { approverScope: 'unit_structure', approverPermissionCode: null },
    { approverScope: 'responsibility_rule', approverPermissionCode: 'timeoff.approve' },
  ])('saves a $approverScope step unchanged', async (scope) => {
    mockListWorkflows.mockResolvedValue({ success: true, data: [{ ...WF_1, steps: [{ ...WF_1.steps[0], ...scope }] }] });
    render(<ApprovalWorkflows />);
    await userEvent.click(await screen.findByRole('button', { name: /edit workflow time off/i }));
    expect(screen.getByLabelText(/approver scope/i)).toHaveValue(scope.approverScope);
    await userEvent.click(screen.getByRole('button', { name: /save workflow/i }));
    await waitFor(() => expect(mockUpdateWorkflow).toHaveBeenCalledWith(
      1, expect.objectContaining({ steps: [expect.objectContaining(scope)] })
    ));
  });

  it('edits the permission a responsibility rule is looked up by', async () => {
    render(<ApprovalWorkflows />);
    await userEvent.click(await screen.findByRole('button', { name: /edit workflow time off/i }));
    await userEvent.selectOptions(screen.getByLabelText(/approver scope/i), 'responsibility_rule');
    await screen.findByRole('option', { name: 'Decide loans of staff' });
    await userEvent.selectOptions(screen.getByLabelText('Permission'), 'Decide loans of staff');
    await userEvent.click(screen.getByRole('button', { name: /save workflow/i }));
    await waitFor(() => expect(mockUpdateWorkflow).toHaveBeenCalledWith(
      1, expect.objectContaining({ steps: [expect.objectContaining({ approverPermissionCode: 'loan.approve' })] })
    ));
  });

  it.each([
    { approverScope: 'company_role', label: 'Role', option: 'Manager', saved: { approverRoleId: 2 } },
    { approverScope: 'company_user', label: 'Person', option: 'Anna Rossi', saved: { approverUserId: 7 } },
  ])('chooses a $approverScope approver by name', async ({ approverScope, label, option, saved }) => {
    render(<ApprovalWorkflows />);
    await userEvent.click(await screen.findByRole('button', { name: /edit workflow time off/i }));
    await userEvent.selectOptions(screen.getByLabelText(/approver scope/i), approverScope);
    await screen.findByRole('option', { name: option });
    await userEvent.selectOptions(screen.getByLabelText(label), option);
    await userEvent.click(screen.getByRole('button', { name: /save workflow/i }));
    await waitFor(() => expect(mockUpdateWorkflow).toHaveBeenCalledWith(
      1, expect.objectContaining({ steps: [expect.objectContaining(saved)] })
    ));
  });

  it.each([
    [{ approverRoleId: 2 }, 'role: Manager'],
    [{ approverUserId: 7, approverName: 'Anna Rossi' }, 'person: Anna Rossi'],
    [{ approverPermissionCode: 'timeoff.approve' }, 'Decide time off'],
  ])('names the approver of a step with %j', async (approver, text) => {
    mockListWorkflows.mockResolvedValue({ success: true, data: [{ ...WF_1, steps: [{ ...WF_1.steps[0], ...approver }] }] });
    render(<ApprovalWorkflows />);
    await userEvent.click(await screen.findByRole('button', { name: /show steps for time off/i }));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('shows and hides step list when steps count is clicked', async () => {
    render(<ApprovalWorkflows />);
    await screen.findByText('Time off');

    await userEvent.click(screen.getByRole('button', { name: /show steps for time off/i }));
    expect(screen.getByText('Unit Manager')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /collapse steps for time off/i }));
    expect(screen.queryByText('Unit Manager')).not.toBeInTheDocument();
  });

  it('opens delete confirm dialog and calls deleteWorkflow on confirm', async () => {
    render(<ApprovalWorkflows />);
    await screen.findByText('Time off');

    await userEvent.click(screen.getByRole('button', { name: /delete workflow time off/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /delete workflow/i })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /confirm delete workflow time off/i }));
    await waitFor(() => expect(mockDeleteWorkflow).toHaveBeenCalledWith(1));
    await waitFor(() => expect(mockListWorkflows).toHaveBeenCalledTimes(2));
  });

  it('shows in the delete dialog why the server refuses, until it is opened again', async () => {
    mockDeleteWorkflow.mockRejectedValueOnce(new Error('This record is still in use'));
    render(<ApprovalWorkflows />);
    await userEvent.click(await screen.findByRole('button', { name: /delete workflow time off/i }));
    await userEvent.click(screen.getByRole('button', { name: /confirm delete workflow time off/i }));

    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This record is still in use');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: /delete workflow time off/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('adds and removes steps in the form', async () => {
    render(<ApprovalWorkflows />);
    await userEvent.click(screen.getByRole('button', { name: /new workflow/i }));

    await userEvent.click(screen.getByRole('button', { name: /add step/i }));

    // After adding a step there should be 2 remove buttons (one per step)
    const removeButtons = screen.getAllByRole('button', { name: /remove step/i });
    expect(removeButtons.length).toBe(2);

    await userEvent.click(removeButtons[1]);
    expect(screen.getAllByRole('button', { name: /remove step/i }).length).toBe(1);
  });
});
