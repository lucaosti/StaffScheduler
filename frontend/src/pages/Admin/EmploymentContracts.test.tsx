/**
 * Employment contracts.
 *
 * The assertions that matter are about the difference between "no limit" and
 * "a limit of zero". A blank field must be omitted from the request, not sent
 * as 0 — one means the contract does not bound that limit and the person falls
 * back to their default, the other caps them at nothing. The same distinction
 * runs through the table and through the open-ended assignment.
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import EmploymentContracts from './EmploymentContracts';

const okResponse = <T,>(data: T) => Promise.resolve({ success: true as const, data });

let permissions: string[] = ['employee.read', 'preferences.manage'];
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 5, permissions } }),
}));

const getContracts = jest.fn();
const createContract = jest.fn();
const updateContract = jest.fn();
const getUserContracts = jest.fn();
const assignContract = jest.fn();
const getLeaveEntitlements = jest.fn();
const setLeaveEntitlement = jest.fn();
const correctUserContract = jest.fn();
const removeUserContract = jest.fn();

jest.mock('../../services/employmentContractService', () => ({
  __esModule: true,
  getContracts: (...a: unknown[]) => getContracts(...a),
  createContract: (...a: unknown[]) => createContract(...a),
  getUserContracts: (...a: unknown[]) => getUserContracts(...a),
  assignContract: (...a: unknown[]) => assignContract(...a),
  getLeaveEntitlements: (...a: unknown[]) => getLeaveEntitlements(...a),
  setLeaveEntitlement: (...a: unknown[]) => setLeaveEntitlement(...a),
  correctUserContract: (...a: unknown[]) => correctUserContract(...a),
  removeUserContract: (...a: unknown[]) => removeUserContract(...a),
  updateContract: (...a: unknown[]) => updateContract(...a),
}));

const getEmployees = jest.fn();
jest.mock('../../services/employeeService', () => ({
  __esModule: true,
  getEmployees: (...a: unknown[]) => getEmployees(...a),
}));

const contract = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'Full time',
  description: null,
  isActive: true,
  maxHoursPerWeek: 40,
  minHoursPerWeek: 0,
  maxHoursPerDay: 8,
  maxConsecutiveDays: 5,
  minHoursBetweenShifts: 11,
  minConsecutiveDaysOff: 2,
  minDaysOffPerPeriod: 3,
  nightWork: false,
  ...over,
});

beforeEach(() => {
  permissions = ['employee.read', 'preferences.manage'];
  getContracts.mockReset().mockImplementation(() => okResponse([contract()]));
  createContract.mockReset().mockImplementation(() => okResponse(contract({ id: 2 })));
  updateContract.mockReset().mockImplementation(() => okResponse(contract()));
  getUserContracts.mockReset().mockImplementation(() =>
    okResponse([
      {
        id: 4,
        userId: 9,
        contractId: 1,
        contractName: 'Full time',
        effectiveFrom: '2033-01-01',
        effectiveTo: null,
      },
    ])
  );
  assignContract.mockReset().mockImplementation(() => okResponse({ id: 5 }));
  getLeaveEntitlements.mockReset().mockImplementation(() => okResponse([{ year: 2032, days: 20 }]));
  setLeaveEntitlement.mockReset().mockImplementation(() => okResponse([]));
  correctUserContract.mockReset().mockImplementation(() => okResponse({ id: 4 }));
  removeUserContract.mockReset().mockImplementation(() => okResponse(null));
  getEmployees
    .mockReset()
    .mockImplementation(() => okResponse([{ id: 9, firstName: 'Grace', lastName: 'Hopper' }]));
});

describe('the catalogue', () => {
  it('lists a contract with its limits', async () => {
    render(<EmploymentContracts />);
    // By role: the name also appears in the contract picker, so a bare text
    // match is ambiguous.
    expect(await screen.findByRole('cell', { name: 'Full time' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '40' })).toBeInTheDocument();
  });

  it('shows an unset limit as not constrained, not as zero', async () => {
    getContracts.mockImplementation(() => okResponse([contract({ maxHoursPerDay: null })]));
    render(<EmploymentContracts />);
    // "0" would read as a cap of no hours at all; a dash would read as unknown.
    expect(await screen.findByText('not constrained')).toBeInTheDocument();
  });

  it('says which contract is for night workers', async () => {
    getContracts.mockImplementation(() => okResponse([contract({ nightWork: true })]));
    render(<EmploymentContracts />);
    expect(await screen.findByRole('cell', { name: /full time.*normally works at night/i })).toBeInTheDocument();
  });

  it('omits a blank limit from the request rather than sending zero', async () => {
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });

    await userEvent.type(screen.getByLabelText('Name'), 'Casual');
    await userEvent.type(screen.getByLabelText('Max hours / week'), '20');
    await userEvent.click(screen.getByRole('button', { name: 'Add contract' }));

    // Sending 0 for the untouched fields would cap someone at nothing.
    await waitFor(() =>
      expect(createContract).toHaveBeenCalledWith({ name: 'Casual', maxHoursPerWeek: 20, nightWork: false })
    );
  });
});

describe('editing', () => {
  it('saves the row in the same form, a cleared limit as null', async () => {
    render(<EmploymentContracts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Full time');

    await userEvent.click(screen.getByLabelText('Normally works at night'));
    await userEvent.clear(screen.getByLabelText('Max hours / week'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Left out, the limit would keep its stored value; the zero is a real one.
    await waitFor(() =>
      expect(updateContract).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ name: 'Full time', maxHoursPerWeek: null, minHoursPerWeek: 0, maxHoursPerDay: 8, nightWork: true })
      )
    );
    expect(await screen.findByRole('button', { name: 'Add contract' })).toBeInTheDocument();
    expect(createContract).not.toHaveBeenCalled();
  });

  it('goes back to an empty create form on cancel', async () => {
    render(<EmploymentContracts />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Add contract' })).toBeInTheDocument();
  });
});

describe('assigning', () => {
  it('sends an empty end date as null, meaning still in force', async () => {
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });

    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
    await userEvent.selectOptions(screen.getByLabelText('Contract'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));

    await waitFor(() =>
      expect(assignContract).toHaveBeenCalledWith(
        9,
        expect.objectContaining({ contractId: 1, effectiveTo: null })
      )
    );
  });

  it('shows an open-ended assignment as still in force', async () => {
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
    // Not a blank cell, which would read as a missing end date rather than as
    // the deliberate absence of one.
    expect(await screen.findByText('still in force')).toBeInTheDocument();
  });

  it('does not fetch a history until someone is chosen', async () => {
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    expect(getUserContracts).not.toHaveBeenCalled();

    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
    await waitFor(() => expect(getUserContracts).toHaveBeenCalledWith(9));
  });

  it('relays the overlap refusal, which is the one that matters', async () => {
    assignContract.mockImplementation(() =>
      Promise.reject(new Error('This user already has a contract covering that period'))
    );
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
    await userEvent.selectOptions(screen.getByLabelText('Contract'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));

    // Two contracts in force at once has no defined meaning, and the server
    // says which period clashed.
    expect(await screen.findByRole('alert')).toHaveTextContent(/covering that period/);
  });
});

describe('vacation days', () => {
  it('lists what the person has and sets it from a year on', async () => {
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    expect(getLeaveEntitlements).not.toHaveBeenCalled();
    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
    expect(await screen.findByText('From 2032: 20 days a year')).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText('From year'));
    await userEvent.type(screen.getByLabelText('From year'), '2033');
    await userEvent.type(screen.getByLabelText('Days a year'), '25.5');
    await userEvent.click(screen.getByRole('button', { name: 'Save vacation days' }));
    await waitFor(() => expect(setLeaveEntitlement).toHaveBeenCalledWith(9, { year: 2033, days: 25.5 }));
    await waitFor(() => expect(getLeaveEntitlements).toHaveBeenCalledTimes(2));
  });

  it('says when nothing is set, and why a save is refused', async () => {
    getLeaveEntitlements.mockImplementation(() => okResponse([]));
    setLeaveEntitlement.mockImplementation(() => Promise.reject(new Error('Not found')));
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
    expect(await screen.findByText('No vacation days are set for this person.')).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Days a year'), '20');
    await userEvent.click(screen.getByRole('button', { name: 'Save vacation days' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not found');
  });
});

describe('changing an assignment', () => {
  const setDate = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  /** The row of the history, which is the second table of the page. */
  const historyButton = async (name: string) => {
    const from = await screen.findByRole('cell', { name: '2033-01-01' });
    return within(from.closest('tr') as HTMLElement).getByRole('button', { name });
  };

  beforeEach(async () => {
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
  });

  it('says that a later contract ends the open one', async () => {
    await historyButton('Edit');
    setDate('In force from', '2033-01-01');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    setDate('In force from', '2034-05-01');
    expect(await screen.findByRole('status')).toHaveTextContent(
      '"Full time" has no end: it will end on the day before 2034-05-01.'
    );
    expect(screen.getByRole('status')).not.toHaveTextContent('no contract');

    setDate('Until (optional)', '2034-12-31');
    expect(screen.getByRole('status')).toHaveTextContent('After 2034-12-31 this person has no contract.');
  });

  it('ends a contract', async () => {
    await userEvent.click(await historyButton('Edit'));
    expect(screen.getByLabelText('In force from')).toHaveValue('2033-01-01');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    setDate('Until (optional)', '2033-06-30');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(correctUserContract).toHaveBeenCalledWith(9, 4, {
        contractId: 1,
        effectiveFrom: '2033-01-01',
        effectiveTo: '2033-06-30',
      })
    );
    expect(await screen.findByRole('button', { name: 'Assign' })).toBeInTheDocument();
    expect(assignContract).not.toHaveBeenCalled();
  });

  it('goes back to a new assignment on cancel', async () => {
    await userEvent.click(await historyButton('Edit'));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Assign' })).toBeInTheDocument();
  });

  it('removes a mistake only after a confirmation', async () => {
    await userEvent.click(await historyButton('Delete'));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(removeUserContract).not.toHaveBeenCalled();

    await userEvent.click(await historyButton('Delete'));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(removeUserContract).toHaveBeenCalledWith(9, 4));
  });
});

it('can end an assignment whose contract is no longer active', async () => {
  getContracts.mockImplementation(() =>
    okResponse([contract({ isActive: false }), contract({ id: 2, name: 'Old', isActive: false }), contract({ id: 3, name: 'New' })])
  );
  render(<EmploymentContracts />);
  await screen.findByRole('cell', { name: 'New' });
  await userEvent.selectOptions(screen.getByLabelText('Person'), '9');
  const offered = () => within(screen.getByLabelText('Contract')).getAllByRole('option').slice(1).map((o) => o.textContent);
  expect(offered()).toEqual(['New']);
  const from = await screen.findByRole('cell', { name: '2033-01-01' });
  await userEvent.click(within(from.closest('tr') as HTMLElement).getByRole('button', { name: 'Edit' }));
  expect(offered()).toEqual(['Full time', 'New']);
  expect(screen.getByLabelText('Contract')).toHaveDisplayValue('Full time');

  fireEvent.change(screen.getByLabelText('Until (optional)'), { target: { value: '2033-06-30' } });
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(correctUserContract).toHaveBeenCalledWith(9, 4, expect.objectContaining({ contractId: 1, effectiveTo: '2033-06-30' }))
  );
});

describe('permissions', () => {
  it('shows the catalogue but no controls to a reader', async () => {
    permissions = ['employee.read'];
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });

    // A scheduling manager needs to see why someone can or cannot take a
    // shift; changing the limits is a different authority.
    expect(screen.queryByRole('button', { name: 'Add contract' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Person')).not.toBeInTheDocument();
  });

  it('never fetches the employee list for a reader', async () => {
    permissions = ['employee.read'];
    render(<EmploymentContracts />);
    await screen.findByRole('cell', { name: 'Full time' });
    expect(getEmployees).not.toHaveBeenCalled();
  });

  it('says on the page that this is not self-service', async () => {
    render(<EmploymentContracts />);
    // These limits are legally bounded and were once editable by the person
    // they applied to — the defect the entity exists to make impossible.
    expect(
      await screen.findByText(/never by the person they apply to/i)
    ).toBeInTheDocument();
  });
});
