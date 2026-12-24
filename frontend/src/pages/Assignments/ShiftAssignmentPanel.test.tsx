/**
 * The planner's half of assignments.
 *
 * Two things matter here. The available-employees list is only fetched while
 * the picker is open — asking the server who can work a shift nobody is
 * looking at is work for an answer nobody reads. And the server's refusal is
 * shown verbatim, because those messages are the only place the scheduling
 * rules are explained to a person.
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import { todayIso } from '../../utils/format';
import ShiftAssignmentPanel from './ShiftAssignmentPanel';

const okResponse = <T,>(data: T) => Promise.resolve({ success: true as const, data });

const getAssignments = jest.fn();
const getAvailableEmployees = jest.fn();
const createAssignment = jest.fn();
const deleteAssignment = jest.fn();
const confirmAssignment = jest.fn();

jest.mock('../../services/assignmentService', () => ({
  __esModule: true,
  getAssignments: (...a: unknown[]) => getAssignments(...a),
  getAvailableEmployees: (...a: unknown[]) => getAvailableEmployees(...a),
  createAssignment: (...a: unknown[]) => createAssignment(...a),
  deleteAssignment: (...a: unknown[]) => deleteAssignment(...a),
  confirmAssignment: (...a: unknown[]) => confirmAssignment(...a),
  declineAssignment: jest.fn(),
  completeAssignment: jest.fn(),
}));

const ada = { id: 1, shiftId: 10, userId: 5, userName: 'Ada Lovelace', status: 'confirmed' };

beforeEach(() => {
  getAssignments.mockReset().mockImplementation(({ lacksSkill }: { lacksSkill?: string }) =>
    okResponse(lacksSkill ? [] : [ada])
  );
  getAvailableEmployees
    .mockReset()
    .mockImplementation(() => okResponse([{ userId: 9, firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com', unavailableReason: null }]));
  createAssignment.mockReset().mockImplementation(() => okResponse({ id: 2 }));
  deleteAssignment.mockReset().mockImplementation(() => okResponse(undefined));
});

describe('ShiftAssignmentPanel', () => {
  it('lists who is already on the shift', async () => {
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    expect(await screen.findByText(/Ada Lovelace/)).toBeInTheDocument();
    expect(getAssignments).toHaveBeenCalledWith({ shiftId: 10 });
  });

  it('marks who lacks a skill the shift requires (#1231)', async () => {
    const grace = { ...ada, id: 2, userId: 6, userName: 'Grace Hopper' };
    getAssignments.mockImplementation(({ lacksSkill }: { lacksSkill?: string }) =>
      okResponse(lacksSkill ? [grace] : [ada, grace])
    );
    render(<ShiftAssignmentPanel shiftId={10} canManage />);

    const mark = await screen.findByText('lacks a required skill that day');
    expect(mark.closest('li')).toHaveTextContent('Grace Hopper');
    expect(getAssignments).toHaveBeenCalledWith({ shiftId: 10, startDate: todayIso(), lacksSkill: 'true' });
  });

  it('does not ask who is available until the picker is opened', async () => {
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Ada Lovelace/);
    // Gated with `enabled` rather than fetched eagerly: the answer is
    // worthless to someone who is not choosing.
    expect(getAvailableEmployees).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Assign someone' }));
    await waitFor(() => expect(getAvailableEmployees).toHaveBeenCalledWith(10));
  });

  it('assigns someone the server says is eligible', async () => {
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Ada Lovelace/);
    await userEvent.click(screen.getByRole('button', { name: 'Assign someone' }));
    await screen.findByText('Grace Hopper');

    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(createAssignment).toHaveBeenCalledWith({ shiftId: 10, userId: 9 }));
  });

  it('shows why a person cannot take the shift, and does not let them be picked', async () => {
    getAvailableEmployees.mockImplementation(() =>
      okResponse([
        { userId: 9, firstName: 'Grace', lastName: 'Hopper', email: 'g@example.com', unavailableReason: null },
        { userId: 7, firstName: 'Alan', lastName: 'Turing', email: 'a@example.com', unavailableReason: 'they are absent at that time' },
      ])
    );
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Ada Lovelace/);
    await userEvent.click(screen.getByRole('button', { name: 'Assign someone' }));
    await screen.findByText('they are absent at that time');

    const [grace, alan] = screen.getAllByRole('button', { name: 'Assign' });
    expect(grace).toBeEnabled();
    expect(alan).toBeDisabled();
    expect(alan).toHaveAccessibleDescription('they are absent at that time');
  });

  it('explains an empty candidate list instead of showing nothing', async () => {
    getAvailableEmployees.mockImplementation(() => okResponse([]));
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Ada Lovelace/);
    await userEvent.click(screen.getByRole('button', { name: 'Assign someone' }));

    // A blank list reads as a broken screen; the reason is the useful part.
    expect(await screen.findByText(/already on this shift/i)).toBeInTheDocument();
  });

  it('relays the rule the server refused on', async () => {
    createAssignment.mockImplementation(() =>
      Promise.reject(new Error('User has a conflicting assignment at this time'))
    );
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Ada Lovelace/);
    await userEvent.click(screen.getByRole('button', { name: 'Assign someone' }));
    await screen.findByText('Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));

    // The picker disables who does not fit, but a rule can still fire between
    // opening it and clicking — and this message is the only place that rule
    // is ever explained to a person.
    expect(await screen.findByRole('alert')).toHaveTextContent(/conflicting assignment/);
  });

  it('removes someone from the shift', async () => {
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Ada Lovelace/);
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(deleteAssignment).toHaveBeenCalledWith(1));
  });

  it('confirms an unanswered invitation for the person, and only that', async () => {
    getAssignments.mockImplementation(() =>
      okResponse([
        { id: 1, shiftId: 10, userId: 5, userName: 'Ada Lovelace', status: 'confirmed' },
        { id: 2, shiftId: 10, userId: 6, userName: 'Alan Turing', status: 'pending' },
      ])
    );
    confirmAssignment.mockImplementation(() => okResponse({ id: 2, status: 'confirmed' }));
    render(<ShiftAssignmentPanel shiftId={10} canManage />);
    await screen.findByText(/Alan Turing/);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(confirmAssignment).toHaveBeenCalledWith(2));
  });

  it('shows no controls to a caller who may only look', async () => {
    render(<ShiftAssignmentPanel shiftId={10} canManage={false} />);
    await screen.findByText(/Ada Lovelace/);
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Assign someone' })).not.toBeInTheDocument();
  });
});
