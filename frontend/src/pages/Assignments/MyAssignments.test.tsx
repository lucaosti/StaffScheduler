/**
 * My shifts.
 *
 * The assertions worth having are about what is NOT offered: confirm and
 * decline appear only on a pending shift, and no self-service complete exists
 * at all. A button the server always refuses teaches the
 * reader that the app is broken rather than that they lack the authority.
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import MyAssignments from './MyAssignments';
import { todayIso } from '../../utils/format';

const okResponse = <T,>(data: T) => Promise.resolve({ success: true as const, data });

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 5, permissions: [] } }),
}));

const getMyAssignments = jest.fn();
const confirmAssignment = jest.fn();
const declineAssignment = jest.fn();
const getOpenShifts = jest.fn();
const takeShift = jest.fn();

jest.mock('../../services/assignmentService', () => ({
  __esModule: true,
  getMyAssignments: (...a: unknown[]) => getMyAssignments(...a),
  getAssignments: jest.fn(),
  confirmAssignment: (...a: unknown[]) => confirmAssignment(...a),
  declineAssignment: (...a: unknown[]) => declineAssignment(...a),
  completeAssignment: jest.fn(),
  createAssignment: jest.fn(),
  deleteAssignment: jest.fn(),
  getAvailableEmployees: jest.fn(),
  getOpenShifts: () => getOpenShifts(),
  takeShift: (...a: unknown[]) => takeShift(...a),
}));

const assignment = (over: Record<string, unknown> = {}) => ({
  id: 1,
  shiftId: 10,
  userId: 5,
  shiftDate: '2033-04-01',
  startTime: '09:00:00',
  endTime: '17:00:00',
  departmentName: 'Ward A',
  status: 'pending',
  assignedAt: '2033-03-01',
  ...over,
});

beforeEach(() => {
  getMyAssignments.mockReset().mockImplementation(() => okResponse([assignment()]));
  confirmAssignment.mockReset().mockImplementation(() => okResponse(assignment({ status: 'confirmed' })));
  declineAssignment.mockReset().mockImplementation(() => okResponse(assignment({ status: 'cancelled' })));
  getOpenShifts.mockReset().mockImplementation(() => okResponse({ shifts: [], truncated: false }));
  takeShift.mockReset().mockImplementation(() => okResponse(assignment({ status: 'confirmed' })));
});

describe('MyAssignments', () => {
  it('reads through the self-service endpoint, not the planner listing', async () => {
    render(<MyAssignments />);
    await screen.findByText('Ward A');
    // `GET /assignments` is gated on `assignment.manage`, which the default
    // Employee role does not hold — filtering it by userId looks equivalent
    // and 403s for exactly the audience this page is for.
    expect(getMyAssignments).toHaveBeenCalledWith(5, { startDate: todayIso() });
  });

  it('starts today, and shows other dates when the person asks for them (#1208)', async () => {
    render(<MyAssignments />);
    await screen.findByText('Ward A');
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-01-31' } });
    await waitFor(() => expect(getMyAssignments).toHaveBeenLastCalledWith(5, { startDate: '2026-01-01', endDate: '2026-01-31' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '' } });
    await waitFor(() => expect(getMyAssignments).toHaveBeenLastCalledWith(5, { startDate: undefined, endDate: '2026-01-31' }));
  });

  it('shows the shift with its day and times', async () => {
    render(<MyAssignments />);
    expect(await screen.findByText('Apr 1, 2033')).toBeInTheDocument();
    expect(await screen.findByText('09:00–17:00')).toBeInTheDocument();
  });

  it('shows the empty state rather than a bare table', async () => {
    getMyAssignments.mockImplementation(() => okResponse([]));
    render(<MyAssignments />);
    expect(await screen.findByText(/no shifts in these dates/i)).toBeInTheDocument();
  });

  it('confirms a pending shift', async () => {
    render(<MyAssignments />);
    await screen.findByText('Ward A');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(confirmAssignment).toHaveBeenCalledWith(1));
  });

  it('declines a pending shift', async () => {
    render(<MyAssignments />);
    await screen.findByText('Ward A');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(declineAssignment).toHaveBeenCalledWith(1));
  });

  it.each([['confirmed'], ['completed'], ['cancelled']])(
    'offers no decision on a %s shift',
    async (status) => {
      getMyAssignments.mockImplementation(() => okResponse([assignment({ status })]));
      render(<MyAssignments />);
      await screen.findByText('Ward A');
      // A settled shift is not a question. Offering the buttons would invite a
      // click the server refuses.
      expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Decline' })).not.toBeInTheDocument();
    }
  );

  it('keeps a declined shift visible with its status', async () => {
    getMyAssignments.mockImplementation(() => okResponse([assignment({ status: 'cancelled' })]));
    render(<MyAssignments />);
    // Removing it would leave someone unsure whether their decline registered.
    expect(await screen.findByText('cancelled')).toBeInTheDocument();
  });

  it('relays the server\'s reason when a decision is refused', async () => {
    confirmAssignment.mockImplementation(() =>
      Promise.reject(new Error('Assignment is not pending'))
    );
    render(<MyAssignments />);
    await screen.findByText('Ward A');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Assignment is not pending');
  });

  describe('open shifts (#1034)', () => {
    const offer = (truncated = false) =>
      getOpenShifts.mockImplementation(() =>
        okResponse({
          shifts: [{ id: 30, date: '2033-04-05', startTime: '08:00:00', endTime: '16:00:00', departmentName: 'Ward B' }],
          truncated,
        })
      );

    it('says when there is none', async () => {
      render(<MyAssignments />);
      expect(await screen.findByText('No shift needs people right now.')).toBeInTheDocument();
    });

    it('takes one, and reloads both lists', async () => {
      offer();
      render(<MyAssignments />);
      expect(await screen.findByText('2033-04-05 08:00–16:00 Ward B')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Take shift' }));
      await waitFor(() => expect(takeShift).toHaveBeenCalledWith(30));
      await waitFor(() => expect(getMyAssignments).toHaveBeenCalledTimes(2));
      expect(getOpenShifts).toHaveBeenCalledTimes(2);
    });

    it('relays why one cannot be taken, and reloads the list', async () => {
      offer();
      takeShift.mockImplementation(() => Promise.reject(new Error('This shift no longer needs people')));
      render(<MyAssignments />);
      await userEvent.click(await screen.findByRole('button', { name: 'Take shift' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('no longer needs people');
      expect(getOpenShifts).toHaveBeenCalledTimes(2);
    });

    it('says when only the first ones were checked', async () => {
      offer(true);
      render(<MyAssignments />);
      expect(await screen.findByText(/more open shifts later on/)).toBeInTheDocument();
    });
  });
});
