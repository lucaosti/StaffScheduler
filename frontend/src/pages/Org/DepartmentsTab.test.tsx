/**
 * Tests for the departments tab, its dialog and its members panel.
 *
 * @author Luca Ostinelli
 */

import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '../../test-utils/renderWithClient';
import DepartmentsTab from './DepartmentsTab';
import * as departmentService from '../../services/departmentService';
import { getEmployees } from '../../services/employeeService';
import { ApiError } from '../../services/apiUtils';
import type { OrgUnit } from '../../types';

jest.mock('../../services/departmentService', () => ({
  __esModule: true,
  getDepartments: jest.fn(),
  createDepartment: jest.fn(),
  updateDepartment: jest.fn(),
  deleteDepartment: jest.fn(),
  addDepartmentMember: jest.fn(),
  removeDepartmentMember: jest.fn(),
}));
jest.mock('../../services/employeeService', () => ({ __esModule: true, getEmployees: jest.fn() }));

let mockPermissions: string[];
jest.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 42, permissions: mockPermissions } }) }));

const ADMIN = ['settings.manage', 'department.manage', 'employee.read'];
const MANAGER = ['department.manage', 'employee.read'];

const units = [
  { id: 10, name: 'Hospital' },
  { id: 11, name: 'Clinic' },
] as OrgUnit[];

const anna = { id: 42, firstName: 'Anna', lastName: 'Rossi', isActive: true };
const bruno = { id: 43, firstName: 'Bruno', lastName: 'Bianchi', isActive: true };
const carla = { id: 44, firstName: 'Carla', lastName: 'Verdi', isActive: false };

const icu = {
  id: 1,
  name: 'ICU',
  description: 'Intensive care',
  managerId: 42,
  managerName: 'Anna Rossi',
  orgUnitId: 10,
  isActive: true,
  employeeCount: 2,
};
const lab = { id: 2, name: 'Lab', description: null, managerId: null, orgUnitId: null, isActive: true, employeeCount: 0 };
const closed = { id: 3, name: 'Closed ward', isActive: false, employeeCount: 0 };

const renderTab = async () => {
  render(<DepartmentsTab units={units} />);
  await screen.findByText('ICU');
};
const row = (name: string) => screen.getByRole('row', { name: new RegExp(`^${name}`) });
const button = (parent: HTMLElement, name: string) => within(parent).getByRole('button', { name });

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions = ADMIN;
  (departmentService.getDepartments as jest.Mock).mockResolvedValue({ success: true, data: [icu, lab, closed] });
  (getEmployees as jest.Mock).mockImplementation(async ({ department, isActive }) => ({
    success: true,
    data: (department === '1' ? [anna, carla] : department === '2' ? [] : [anna, bruno, carla]).filter(
      (person) => isActive === undefined || person.isActive
    ),
  }));
  for (const call of [
    departmentService.createDepartment,
    departmentService.updateDepartment,
    departmentService.deleteDepartment,
    departmentService.addDepartmentMember,
    departmentService.removeDepartmentMember,
  ]) {
    (call as jest.Mock).mockResolvedValue({ success: true });
  }
});

describe('<DepartmentsTab />', () => {
  it('lists the active departments with manager, unit and member count', async () => {
    await renderTab();
    for (const text of ['Intensive care', 'Anna Rossi', 'Hospital', '2']) {
      expect(within(row('ICU')).getByText(text)).toBeInTheDocument();
    }
    expect(row('Lab')).toBeInTheDocument();
    expect(screen.queryByText('Closed ward')).not.toBeInTheDocument();
  });

  it('shows a department manager only the controls of their own department', async () => {
    mockPermissions = MANAGER;
    await renderTab();
    expect(button(row('ICU'), 'Edit')).toBeInTheDocument();
    expect(button(row('ICU'), 'Members')).toBeInTheDocument();
    expect(within(row('Lab')).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new department|delete/i })).not.toBeInTheDocument();
  });

  it('shows no control to someone who only belongs to a department', async () => {
    mockPermissions = [];
    await renderTab();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('creates a department', async () => {
    await renderTab();
    await userEvent.click(screen.getByRole('button', { name: 'New department' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Radiology');
    await userEvent.type(screen.getByLabelText('Description'), 'Imaging');
    await userEvent.selectOptions(screen.getByLabelText('Manager'), 'Bruno Bianchi');
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Clinic');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(departmentService.createDepartment).toHaveBeenCalledWith({
      name: 'Radiology',
      description: 'Imaging',
      managerId: 43,
      orgUnitId: 11,
    });
    // The list is loaded again, so the new department shows up.
    expect(departmentService.getDepartments).toHaveBeenCalledTimes(2);
  });

  it('refuses a department without a name before sending anything', async () => {
    await renderTab();
    await userEvent.click(screen.getByRole('button', { name: 'New department' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Name is required')).toBeInTheDocument();
    expect(departmentService.createDepartment).not.toHaveBeenCalled();
  });

  it('edits a department starting from its current values', async () => {
    await renderTab();
    await userEvent.click(button(row('ICU'), 'Edit'));
    expect(screen.getByLabelText('Name')).toHaveValue('ICU');
    expect(screen.getByLabelText('Description')).toHaveValue('Intensive care');
    expect(screen.getByLabelText('Manager')).toHaveDisplayValue('Anna Rossi');
    expect(screen.getByLabelText('Org unit')).toHaveDisplayValue('Hospital');

    await userEvent.type(screen.getByLabelText('Name'), ' 2');
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Clinic');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(departmentService.updateDepartment).toHaveBeenCalledWith(1, {
      name: 'ICU 2',
      description: 'Intensive care',
      managerId: 42,
      orgUnitId: 11,
    });
  });

  it('edits a department that has no manager and no unit', async () => {
    await renderTab();
    await userEvent.click(button(row('Lab'), 'Edit'));
    expect(screen.getByLabelText('Manager')).toHaveDisplayValue('No manager');
    await userEvent.type(screen.getByLabelText('Description'), 'Tests');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(departmentService.updateDepartment).toHaveBeenCalledWith(2, { name: 'Lab', description: 'Tests' })
    );
  });

  it('keeps the dialog open and shows why a save was refused', async () => {
    (departmentService.updateDepartment as jest.Mock).mockRejectedValue(
      new ApiError('Department name already in use', 409)
    );
    await renderTab();
    await userEvent.click(button(row('ICU'), 'Edit'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await within(screen.getByRole('dialog')).findByText('Department name already in use')).toBeInTheDocument();
  });

  it('deletes a department after confirmation', async () => {
    await renderTab();
    await userEvent.click(button(row('Lab'), 'Delete'));
    expect(departmentService.deleteDepartment).not.toHaveBeenCalled();
    await userEvent.click(button(screen.getByRole('dialog'), 'Delete'));
    await waitFor(() => expect(departmentService.deleteDepartment).toHaveBeenCalledWith(2));
  });

  it('says what to do when a department in use cannot be deleted', async () => {
    (departmentService.deleteDepartment as jest.Mock).mockRejectedValue(
      new ApiError('Cannot delete department with assigned employees', 409)
    );
    await renderTab();
    await userEvent.click(button(row('ICU'), 'Delete'));
    await userEvent.click(button(screen.getByRole('dialog'), 'Delete'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This department still has members. Remove them first, then delete it.'
    );
  });

  it('lists members, inactive ones included, and adds one who is not there yet', async () => {
    await renderTab();
    await userEvent.click(button(row('ICU'), 'Members'));
    const panel = screen.getByRole('region', { name: 'Members of ICU' });
    expect(await within(panel).findByText('Carla Verdi')).toBeInTheDocument();
    expect(within(panel).getByText('inactive')).toBeInTheDocument();

    const person = within(panel).getByLabelText('Person');
    expect(within(person).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose a person', 'Bruno Bianchi']);
    await userEvent.selectOptions(person, 'Bruno Bianchi');
    await userEvent.click(button(panel, 'Add member'));
    expect(departmentService.addDepartmentMember).toHaveBeenCalledWith(1, 43);
    await waitFor(() => expect(person).toHaveValue(''));
  });

  it('removes a member, and shows a refusal', async () => {
    (departmentService.removeDepartmentMember as jest.Mock).mockRejectedValue(new ApiError('User not found', 404));
    await renderTab();
    await userEvent.click(button(row('ICU'), 'Members'));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Carla Verdi' }));
    expect(departmentService.removeDepartmentMember).toHaveBeenCalledWith(1, 44);
    expect(await screen.findByText('User not found')).toBeInTheDocument();
  });

  it('invites to add people when a department has none', async () => {
    await renderTab();
    await userEvent.click(button(row('Lab'), 'Members'));
    expect(await screen.findByText('No members yet')).toBeInTheDocument();
  });

  it('shows the empty state when there are no departments', async () => {
    (departmentService.getDepartments as jest.Mock).mockResolvedValue({ success: true, data: [] });
    render(<DepartmentsTab units={units} />);
    expect(await screen.findByText('No departments yet')).toBeInTheDocument();
  });
});
