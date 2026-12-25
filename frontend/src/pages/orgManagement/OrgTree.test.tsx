/**
 * Tests for OrgTree and its create/edit dialog.
 *
 * @author Luca Ostinelli
 */

import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '../../test-utils/renderWithClient';
import OrgTree from './OrgTree';
import * as orgService from '../../services/orgService';
import type { OrgUnitNode } from '../../services/orgService';
import { getEmployees } from '../../services/employeeService';
import { ApiError } from '../../services/apiUtils';

jest.mock('../../services/orgService', () => ({
  __esModule: true,
  createUnit: jest.fn(),
  updateUnit: jest.fn(),
  deleteUnit: jest.fn(),
}));
jest.mock('../../services/employeeService', () => ({ __esModule: true, getEmployees: jest.fn() }));

const node = (overrides: Partial<OrgUnitNode>): OrgUnitNode => ({
  id: 1,
  name: 'Hospital',
  description: null,
  parentId: null,
  managerUserId: null,
  managerName: null,
  isActive: true,
  createdAt: '2025-01-01',
  updatedAt: '2025-01-01',
  children: [],
  ...overrides,
});

const beds = node({ id: 3, name: 'Beds', parentId: 2 });
const ward = node({ id: 2, name: 'Ward', parentId: 1, managerUserId: 42, managerName: 'Anna Rossi', children: [beds] });
const hospital = node({ children: [ward] });
const clinic = node({ id: 4, name: 'Clinic', isActive: false, managerUserId: 99, managerName: 'Gino Neri' });

const onViewMembers = jest.fn();

const renderTree = async (canAdmin = true) => {
  render(
    <OrgTree
      units={[hospital, ward, beds, clinic]}
      tree={[hospital, clinic]}
      canAdmin={canAdmin}
      onViewMembers={onViewMembers}
    />
  );
  await screen.findByText('Anna Rossi');
};

const row = (name: string) => screen.getByRole('row', { name: new RegExp(`^${name}`) });
const optionsOf = (label: string) =>
  within(screen.getByLabelText(label)).getAllByRole('option').map((o) => o.textContent);

beforeEach(() => {
  jest.clearAllMocks();
  (getEmployees as jest.Mock).mockResolvedValue({
    success: true,
    data: [
      { id: 42, firstName: 'Anna', lastName: 'Rossi', isActive: true },
      { id: 43, firstName: 'Bruno', lastName: 'Bianchi', isActive: true },
    ],
  });
  for (const call of [orgService.createUnit, orgService.updateUnit, orgService.deleteUnit]) {
    (call as jest.Mock).mockResolvedValue({ success: true });
  }
});

describe('<OrgTree />', () => {
  it('shows the empty state when there are no units', async () => {
    render(<OrgTree units={[]} tree={[]} canAdmin onViewMembers={onViewMembers} />);
    expect(await screen.findByText(/no org units yet/i)).toBeInTheDocument();
  });

  it('lists nested units with their status and manager', async () => {
    await renderTree();
    expect(within(row('Hospital')).getByText('active')).toBeInTheDocument();
    expect(within(row('Hospital')).getByText('-')).toBeInTheDocument();
    expect(within(row('Ward')).getByText('Anna Rossi')).toBeInTheDocument();
    expect(row('Beds')).toBeInTheDocument();
    expect(within(row('Clinic')).getByText('inactive')).toBeInTheDocument();
    expect(within(row('Clinic')).getByText('Gino Neri')).toBeInTheDocument();
  });

  it('opens the members of a unit', async () => {
    await renderTree();
    await userEvent.click(within(row('Ward')).getByRole('button', { name: 'Members' }));
    expect(onViewMembers).toHaveBeenCalledWith(2);
  });

  it('offers no create, edit or delete without the permission', async () => {
    await renderTree(false);
    expect(screen.queryByRole('button', { name: /new unit|edit|delete/i })).not.toBeInTheDocument();
  });

  it('creates a unit', async () => {
    await renderTree();
    await userEvent.click(screen.getByRole('button', { name: 'New unit' }));
    await userEvent.type(screen.getByLabelText('Unit name'), 'ICU');
    await userEvent.type(screen.getByLabelText('Description'), 'Intensive care');
    expect(screen.queryByLabelText('Active unit')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Parent unit'), 'Hospital');
    await screen.findByRole('option', { name: 'Bruno Bianchi' });
    await userEvent.selectOptions(screen.getByLabelText('Manager'), 'Bruno Bianchi');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(orgService.createUnit).toHaveBeenCalledWith({
      name: 'ICU', description: 'Intensive care', parentId: 1, managerUserId: 43,
    });
  });

  it('refuses a unit without a name before sending anything', async () => {
    await renderTree();
    await userEvent.click(screen.getByRole('button', { name: 'New unit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Name is required')).toBeInTheDocument();
    expect(orgService.createUnit).not.toHaveBeenCalled();
  });

  it('edits every field of a unit, starting from its current values', async () => {
    await renderTree();
    await userEvent.click(within(row('Ward')).getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Unit name')).toHaveValue('Ward');
    expect(screen.getByLabelText('Parent unit')).toHaveDisplayValue('Hospital');
    expect(screen.getByLabelText('Manager')).toHaveDisplayValue('Anna Rossi');
    expect(screen.getByLabelText('Active unit')).toBeChecked();

    await userEvent.type(screen.getByLabelText('Unit name'), ' B');
    await userEvent.selectOptions(screen.getByLabelText('Parent unit'), 'Clinic');
    await userEvent.selectOptions(screen.getByLabelText('Manager'), 'No manager');
    await userEvent.type(screen.getByLabelText('Description'), 'Closed in May');
    await userEvent.click(screen.getByLabelText('Active unit'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(orgService.updateUnit).toHaveBeenCalledWith(2, {
      name: 'Ward B', description: 'Closed in May', parentId: 4, managerUserId: null, isActive: false,
    });
  });

  it('keeps the rest when only the name changes', async () => {
    await renderTree();
    await userEvent.click(within(row('Ward')).getByRole('button', { name: 'Edit' }));
    await userEvent.type(screen.getByLabelText('Unit name'), ' B');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(orgService.updateUnit).toHaveBeenCalledWith(2, {
        name: 'Ward B', description: '', parentId: 1, managerUserId: 42, isActive: true,
      })
    );
  });

  it('does not offer a unit its own branch as parent', async () => {
    await renderTree();
    await userEvent.click(within(row('Ward')).getByRole('button', { name: 'Edit' }));
    expect(optionsOf('Parent unit')).toEqual(['No parent (root)', 'Hospital', 'Clinic']);
  });

  it('offers active people as manager, and the current one even when it cannot be listed', async () => {
    await renderTree();
    await userEvent.click(within(row('Clinic')).getByRole('button', { name: 'Edit' }));
    await screen.findByRole('option', { name: 'Bruno Bianchi' });
    expect(getEmployees).toHaveBeenCalledWith(expect.objectContaining({ isActive: 'true' }));
    expect(optionsOf('Manager')).toEqual(['No manager', 'Gino Neri', 'Anna Rossi', 'Bruno Bianchi']);
    expect(screen.getByLabelText('Manager')).toHaveDisplayValue('Gino Neri');
  });

  it('keeps the dialog open and shows why a save was refused', async () => {
    (orgService.updateUnit as jest.Mock).mockRejectedValue(new ApiError('cycle detected in parent chain', 409));
    await renderTree();
    await userEvent.click(within(row('Ward')).getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await within(screen.getByRole('dialog')).findByText('cycle detected in parent chain')).toBeInTheDocument();
  });

  it('deletes a unit after confirmation, and shows a refusal', async () => {
    (orgService.deleteUnit as jest.Mock).mockRejectedValue(new ApiError('Unit is in use', 409));
    await renderTree();
    await userEvent.click(within(row('Beds')).getByRole('button', { name: 'Delete' }));
    expect(orgService.deleteUnit).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    expect(orgService.deleteUnit).toHaveBeenCalledWith(3);
    expect(await screen.findByText('Unit is in use')).toBeInTheDocument();
  });
});
