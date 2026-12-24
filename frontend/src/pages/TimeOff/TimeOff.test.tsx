/**
 * Time off.
 *
 * Two things carry weight beyond the plumbing. The approver's queue must not
 * be fetched by someone who cannot act on it — a queue nobody may decide is a
 * list of other people's private business. And an approved request is not yet
 * time off: approval writes an unavailability row, and until that exists the
 * optimizer has never been told, which is the difference between "approved"
 * and "you are actually off".
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { render } from '../../test-utils/renderWithClient';
import { todayIso } from '../../utils/format';
import TimeOff from './TimeOff';

const okResponse = <T,>(data: T) => Promise.resolve({ success: true as const, data });

let permissions: string[] = [];
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 5, permissions } }),
}));

const getTimeOffRequests = jest.fn();
const createTimeOffRequest = jest.fn();
const cancelTimeOff = jest.fn();
const getLeaveUsage = jest.fn();
const getUnavailability = jest.fn();
const declareUnavailability = jest.fn();
const removeUnavailability = jest.fn();

jest.mock('../../services/timeOffService', () => ({
  __esModule: true,
  getTimeOffRequests: (...a: unknown[]) => getTimeOffRequests(...a),
  createTimeOffRequest: (...a: unknown[]) => createTimeOffRequest(...a),
  cancelTimeOff: (...a: unknown[]) => cancelTimeOff(...a),
  getLeaveUsage: (...a: unknown[]) => getLeaveUsage(...a),
  getUnavailability: () => getUnavailability(),
  declareUnavailability: (...a: unknown[]) => declareUnavailability(...a),
  removeUnavailability: (...a: unknown[]) => removeUnavailability(...a),
}));

const approvePendingItem = jest.fn();
const rejectPendingItem = jest.fn();
jest.mock('../../services/pendingApprovalService', () => ({
  __esModule: true,
  approvePendingItem: (...a: unknown[]) => approvePendingItem(...a),
  rejectPendingItem: (...a: unknown[]) => rejectPendingItem(...a),
}));

const getEmployees = jest.fn();
jest.mock('../../services/employeeService', () => ({
  __esModule: true,
  getEmployees: (...a: unknown[]) => getEmployees(...a),
}));

const renderPage = () => render(<MemoryRouter><TimeOff /></MemoryRouter>);
/** The request form: the list below it has a From and a To of its own. */
const form = () => within(screen.getByRole('form', { name: 'Request' }));

const uncoveredShifts = [
  { shiftId: 30, date: '2033-04-02', startTime: '08:00:00', endTime: '16:00:00', departmentName: 'Ward' },
];

const req = (over: Record<string, unknown> = {}) => ({
  id: 1,
  userId: 5,
  userName: 'Olive Own',
  startDate: '2033-04-01',
  endDate: '2033-04-03',
  startTime: null,
  endTime: null,
  type: 'vacation',
  reason: 'Holiday',
  status: 'pending',
  reviewerId: null,
  reviewedAt: null,
  reviewNotes: null,
  unavailabilityId: null,
  createdAt: 'x',
  updatedAt: 'x',
  ...over,
});

beforeEach(() => {
  permissions = [];
  getEmployees.mockReset().mockImplementation(() =>
    okResponse([
      { id: 5, firstName: 'Olive', lastName: 'Own', isActive: true },
      { id: 7, firstName: 'Ada', lastName: 'Byron', isActive: true },
    ])
  );
  getTimeOffRequests.mockReset().mockImplementation(() => okResponse([req()]));
  createTimeOffRequest.mockReset().mockImplementation(() => okResponse(req()));
  approvePendingItem.mockReset().mockImplementation(() => okResponse(req({ status: 'approved' })));
  rejectPendingItem.mockReset().mockImplementation(() => okResponse(req({ status: 'rejected' })));
  cancelTimeOff.mockReset().mockImplementation(() => okResponse(req({ status: 'cancelled' })));
  getLeaveUsage.mockReset().mockImplementation(() => okResponse([]));
  getUnavailability.mockReset().mockImplementation(() => okResponse([]));
  declareUnavailability.mockReset().mockImplementation(() => okResponse(null));
  removeUnavailability.mockReset().mockImplementation(() => okResponse(null));
});

describe('TimeOff', () => {
  it('asks only for the signed-in user\'s requests', async () => {
    renderPage();
    await screen.findByText('2033-04-01 → 2033-04-03');
    expect(getTimeOffRequests).toHaveBeenCalledWith({ userId: 5, startDate: todayIso(-30) });
  });

  it('asks for the dates chosen for the list, and exports the same ones', async () => {
    renderPage();
    await screen.findByText('2033-04-01 → 2033-04-03');
    fireEvent.change(screen.getAllByLabelText('From')[1], { target: { value: '2033-01-01' } });
    fireEvent.change(screen.getAllByLabelText('To')[1], { target: { value: '2033-12-31' } });

    await waitFor(() =>
      expect(getTimeOffRequests).toHaveBeenLastCalledWith({ userId: 5, startDate: '2033-01-01', endDate: '2033-12-31' })
    );
    expect(await screen.findByRole('link', { name: 'Export CSV' })).toHaveAttribute(
      'href',
      expect.stringContaining('/time-off/export?startDate=2033-01-01&endDate=2033-12-31')
    );
  });

  it('submits a request', async () => {
    renderPage();
    await screen.findByText('2033-04-01 → 2033-04-03');

    await userEvent.clear(form().getByLabelText('From'));
    await userEvent.type(form().getByLabelText('From'), '2033-05-01');
    await userEvent.clear(form().getByLabelText('To'));
    await userEvent.type(form().getByLabelText('To'), '2033-05-05');
    await userEvent.click(screen.getByRole('button', { name: 'Request' }));

    await waitFor(() =>
      expect(createTimeOffRequest).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2033-05-01', endDate: '2033-05-05', type: 'vacation' })
      )
    );
  });

  it('shows the leave the dates use before they are sent, year by year', async () => {
    getLeaveUsage.mockImplementation(({ startDate }: { startDate: string }) =>
      okResponse(
        startDate === '2033-12-30'
          ? [
              { year: 2033, entitlement: 25, taken: 10, requested: 2 },
              { year: 2034, entitlement: null, taken: 0, requested: 3 },
            ]
          : []
      )
    );
    renderPage();
    await userEvent.clear(form().getByLabelText('To'));
    await userEvent.type(form().getByLabelText('To'), '2034-01-03');
    await userEvent.clear(form().getByLabelText('From'));
    await userEvent.type(form().getByLabelText('From'), '2033-12-30');

    expect(
      await screen.findByText(/2033: days used 2, left 13 of 25; 2034: days used 3, already taken 0/)
    ).toBeInTheDocument();
    expect(getLeaveUsage).toHaveBeenLastCalledWith({
      userId: undefined, startDate: '2033-12-30', endDate: '2034-01-03', partOfDay: false,
    });
    expect(createTimeOffRequest).not.toHaveBeenCalled();

    // Only a vacation uses leave.
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'sick');
    expect(screen.queryByText(/days used/)).not.toBeInTheDocument();
  });

  it('asks for some hours of one day', async () => {
    renderPage();
    await userEvent.click(screen.getByLabelText('Part of a day'));
    expect(form().queryByLabelText('To')).not.toBeInTheDocument();
    await userEvent.clear(form().getByLabelText('From'));
    await userEvent.type(form().getByLabelText('From'), '2033-05-01');
    await userEvent.type(screen.getByLabelText('From time'), '12:00');
    await userEvent.type(screen.getByLabelText('To time'), '08:00');
    await waitFor(() =>
      expect(getLeaveUsage).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2033-05-01', endDate: '2033-05-01', partOfDay: true })
      )
    );

    await userEvent.click(screen.getByRole('button', { name: 'Request' }));
    expect(await screen.findByText('endTime must be after startTime')).toBeInTheDocument();
    expect(createTimeOffRequest).not.toHaveBeenCalled();

    await userEvent.clear(screen.getByLabelText('To time'));
    await userEvent.type(screen.getByLabelText('To time'), '16:00');
    await userEvent.click(screen.getByRole('button', { name: 'Request' }));
    await waitFor(() =>
      expect(createTimeOffRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          startDate: '2033-05-01', endDate: '2033-05-01', startTime: '12:00', endTime: '16:00',
        })
      )
    );
  });

  it('sends no hours once the part of a day is taken back', async () => {
    renderPage();
    await userEvent.click(screen.getByLabelText('Part of a day'));
    await userEvent.type(screen.getByLabelText('From time'), '12:00');
    await userEvent.click(screen.getByLabelText('Part of a day'));
    await userEvent.click(screen.getByRole('button', { name: 'Request' }));
    await waitFor(() => expect(createTimeOffRequest).toHaveBeenCalled());
    expect(createTimeOffRequest.mock.calls[0][0].startTime).toBeUndefined();
  });

  it('shows the hours of a request for a part of a day', async () => {
    getTimeOffRequests.mockImplementation(() =>
      okResponse([req({ endDate: '2033-04-01', startTime: '08:00:00', endTime: '12:00:00' })])
    );
    renderPage();
    expect(await screen.findByText('2033-04-01 08:00–12:00')).toBeInTheDocument();
  });

  it('omits an empty reason rather than sending an empty string', async () => {
    renderPage();
    await screen.findByText('2033-04-01 → 2033-04-03');
    await userEvent.click(screen.getByRole('button', { name: 'Request' }));
    await waitFor(() =>
      expect(createTimeOffRequest).toHaveBeenCalledWith(
        expect.objectContaining({ reason: undefined })
      )
    );
  });

  it('cancels a pending request of one\'s own', async () => {
    renderPage();
    await screen.findByText('2033-04-01 → 2033-04-03');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(cancelTimeOff).toHaveBeenCalledWith(1));
  });

  it('withdraws approved time off that has not started, after a confirmation', async () => {
    getTimeOffRequests.mockImplementation(() => okResponse([req({ status: 'approved' })]));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    expect(cancelTimeOff).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Withdraw' }));
    await waitFor(() => expect(cancelTimeOff).toHaveBeenCalledWith(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the time off when the confirmation is cancelled', async () => {
    getTimeOffRequests.mockImplementation(() => okResponse([req({ status: 'approved' })]));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(cancelTimeOff).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', { status: 'rejected' }],
    ['approved and already started', { status: 'approved', startDate: '2020-04-01' }],
  ])('offers no cancellation on a request that is %s', async (_name, over) => {
    getTimeOffRequests.mockImplementation(() => okResponse([req(over)]));
    renderPage();
    await screen.findByText(/→ 2033-04-03/);
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
  });

  describe('days the person cannot work (#1034)', () => {
    const openForm = async () => {
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Declare days' }));
      const form = within(screen.getByRole('dialog'));
      fireEvent.change(form.getByLabelText('From'), { target: { value: '2033-06-01' } });
      fireEvent.change(form.getByLabelText('To'), { target: { value: '2033-06-02' } });
      return form;
    };

    it('declares them and closes the form', async () => {
      const form = await openForm();
      await userEvent.click(form.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(declareUnavailability).toHaveBeenCalledWith({ startDate: '2033-06-01', endDate: '2033-06-02', reason: undefined });
    });

    it('sends nothing when the days are in the wrong order', async () => {
      const form = await openForm();
      fireEvent.change(form.getByLabelText('To'), { target: { value: '2033-05-01' } });
      await userEvent.click(form.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(form.getByLabelText('To')).toHaveClass('is-invalid'));
      expect(declareUnavailability).not.toHaveBeenCalled();
    });

    it('shows why the server refused them, and keeps the form open', async () => {
      declareUnavailability.mockImplementation(() => Promise.reject(new Error('You are already planned')));
      const form = await openForm();
      await userEvent.click(form.getByRole('button', { name: 'Save' }));
      expect(await form.findByText(/already planned/)).toBeInTheDocument();
    });

    it('lists what was declared and takes it back', async () => {
      getUnavailability.mockImplementation(() =>
        okResponse([
          { id: 8, userId: 5, userName: 'Olive Own', startDate: '2033-06-01', endDate: '2033-06-02', reason: 'Exam' },
          { id: 9, userId: 5, userName: 'Olive Own', startDate: '2033-07-01', endDate: '2033-07-01', reason: null },
        ])
      );
      renderPage();
      expect(await screen.findByText('Exam')).toBeInTheDocument();
      expect(screen.getByText('2033-07-01')).toBeInTheDocument();
      await userEvent.click(screen.getAllByRole('button', { name: 'Take back' })[0]);
      await waitFor(() => expect(removeUnavailability).toHaveBeenCalledWith(8));
    });

    it('shows an approver the days of the people in their scope, apart from their own, and removes them', async () => {
      permissions = ['timeoff.approve'];
      getUnavailability.mockImplementation(() =>
        okResponse([
          { id: 8, userId: 5, userName: 'Olive Own', startDate: '2033-06-01', endDate: '2033-06-01', reason: null },
          { id: 9, userId: 7, userName: 'Ada Byron', startDate: '2033-07-01', endDate: '2033-07-02', reason: null },
        ])
      );
      renderPage();
      const row = (await screen.findByText('Ada Byron')).closest('li')!;
      expect(row).toHaveTextContent('2033-07-01 → 2033-07-02');
      expect(screen.getAllByRole('button', { name: 'Take back' })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: 'Remove' })).toHaveLength(1);
      await userEvent.click(within(row).getByRole('button', { name: 'Remove' }));
      await waitFor(() => expect(removeUnavailability).toHaveBeenCalledWith(9));
    });

    it('does not show that list to anyone else', async () => {
      renderPage();
      expect(await screen.findByText('You have declared no days.')).toBeInTheDocument();
      expect(screen.queryByText('Days people cannot work')).not.toBeInTheDocument();
    });

    it('shows why a declaration could not be taken back', async () => {
      getUnavailability.mockImplementation(() =>
        okResponse([{ id: 8, userId: 5, userName: 'Olive Own', startDate: '2033-06-01', endDate: '2033-06-02', reason: null }])
      );
      removeUnavailability.mockImplementation(() => Promise.reject(new Error('Unavailability not found')));
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Take back' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Unavailability not found');
    });
  });

  it('shows the note of the person who decided', async () => {
    getTimeOffRequests.mockImplementation(() =>
      okResponse([req({ status: 'rejected', reviewNotes: 'Two colleagues are away' })])
    );
    renderPage();
    expect(await screen.findByText('Two colleagues are away')).toBeInTheDocument();
  });

  describe('approved is not yet off', () => {
    it('says the absence is not recorded until an unavailability row exists', async () => {
      getTimeOffRequests.mockImplementation(() =>
        okResponse([req({ status: 'approved', unavailabilityId: null })])
      );
      renderPage();
      // The distinction someone reading this page most needs before making
      // plans: approval alone has not told the optimizer anything.
      expect(await screen.findByText('Not yet recorded')).toBeInTheDocument();
    });

    it('says it is recorded once the row exists', async () => {
      getTimeOffRequests.mockImplementation(() =>
        okResponse([req({ status: 'approved', unavailabilityId: 77 })])
      );
      renderPage();
      expect(await screen.findByText('Recorded')).toBeInTheDocument();
    });

    it('says nothing about it for a request nobody has decided', async () => {
      renderPage();
      await screen.findByText('2033-04-01 → 2033-04-03');
      // "Not yet recorded" on a pending request would read as a problem
      // rather than as the ordinary state of not having been decided.
      expect(screen.queryByText('Not yet recorded')).not.toBeInTheDocument();
    });
  });

  describe('the approver queue', () => {
    it('is not fetched at all without timeoff.approve', async () => {
      renderPage();
      await screen.findByText('2033-04-01 → 2033-04-03');
      // Gated with `enabled`, not hidden after fetching: a queue nobody may
      // decide is a list of other people's private business.
      expect(getTimeOffRequests).toHaveBeenCalledTimes(1);
      expect(getTimeOffRequests).not.toHaveBeenCalledWith({ status: 'pending' });
      expect(screen.queryByText(/awaiting a decision/i)).not.toBeInTheDocument();
    });

    it('is fetched and shown with timeoff.approve', async () => {
      permissions = ['timeoff.approve'];
      renderPage();
      expect(await screen.findByText(/awaiting a decision/i)).toBeInTheDocument();
      await waitFor(() =>
        expect(getTimeOffRequests).toHaveBeenCalledWith({ status: 'pending' })
      );
    });

    it('names the person, and offers the decision only where the server gives it to the caller', async () => {
      permissions = ['timeoff.approve'];
      getTimeOffRequests.mockImplementation(({ userId }: { userId?: number }) =>
        okResponse(
          userId
            ? []
            : [
                req({ userId: 7, userName: 'Ada Byron', pendingApprovalId: 31 }),
                req({ id: 2, userId: 8, userName: 'Bob Stone', pendingApprovalId: null }),
              ]
        )
      );
      renderPage();
      const theirs = await screen.findByRole('row', { name: /Bob Stone/ });
      expect(within(theirs).queryByRole('button')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Reject — Ada Byron, 2033-04-01 → 2033-04-03' })).toBeInTheDocument();
    });

    it('shows what each vacation uses of the leave', async () => {
      permissions = ['timeoff.approve'];
      const leave = [{ year: 2033, entitlement: 25, taken: 24, requested: 3 }];
      getTimeOffRequests.mockImplementation(({ userId }: { userId?: number }) =>
        okResponse(userId ? [] : [req({ userId: 7, userName: 'Ada Byron', pendingApprovalId: 31, leave })])
      );
      renderPage();
      expect(await screen.findByRole('cell', { name: '2033: days used 3, left -2 of 25' })).toBeInTheDocument();
    });

    it('approves and rejects, each with its note', async () => {
      permissions = ['timeoff.approve'];
      getTimeOffRequests.mockImplementation(() => okResponse([req({ pendingApprovalId: 31 })]));
      renderPage();
      // Wait for the queue itself, not just its heading: the heading renders
      // while the query is still in flight.
      await userEvent.click(await screen.findByRole('button', { name: /^Approve/ }));
      await userEvent.type(screen.getByLabelText(/note/i), 'Enjoy');
      await userEvent.click(screen.getByRole('button', { name: 'Confirm approve' }));
      await waitFor(() => expect(approvePendingItem).toHaveBeenCalledWith(31, 'Enjoy'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

      await userEvent.click(screen.getByRole('button', { name: /^Reject/ }));
      await userEvent.type(screen.getByLabelText(/note/i), 'Too many away');
      await userEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
      await waitFor(() => expect(rejectPendingItem).toHaveBeenCalledWith(31, 'Too many away'));
    });

    it('keeps the dialog open with the server\'s reason when a decision is refused', async () => {
      permissions = ['timeoff.approve'];
      getTimeOffRequests.mockImplementation(() => okResponse([req({ pendingApprovalId: 31 })]));
      approvePendingItem.mockImplementation(() => Promise.reject(new Error('Already decided')));
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: /^Approve/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Confirm approve' }));
      expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('Already decided');
    });
  });

  describe('recording an absence for someone else', () => {
    it('is not offered without timeoff.approve', async () => {
      permissions = ['employee.read'];
      renderPage();
      await screen.findByText('2033-04-01 → 2033-04-03');
      expect(screen.queryByLabelText('For')).not.toBeInTheDocument();
      expect(getEmployees).not.toHaveBeenCalled();
    });

    it('sends the person and links to the shifts left open', async () => {
      permissions = ['timeoff.approve', 'employee.read'];
      createTimeOffRequest.mockImplementation(() => okResponse(req({ userId: 7, status: 'approved', uncoveredShifts })));
      renderPage();
      await screen.findByRole('option', { name: 'Ada Byron' });
      // One's own absence is the default, not a second entry in the list.
      expect(screen.queryByRole('option', { name: 'Olive Own' })).not.toBeInTheDocument();
      await userEvent.selectOptions(screen.getByLabelText('For'), '7');
      await userEvent.click(screen.getByRole('button', { name: 'Record absence' }));

      expect(await screen.findByRole('link', { name: '2033-04-02 08:00–16:00 Ward' })).toHaveAttribute(
        'href',
        '/shifts?staff=30'
      );
      expect(createTimeOffRequest).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }));
    });
  });

  it('shows the shifts an approval leaves open', async () => {
    permissions = ['timeoff.approve'];
    getTimeOffRequests.mockImplementation(() => okResponse([req({ pendingApprovalId: 31 })]));
    approvePendingItem.mockImplementation(() => okResponse(req({ status: 'approved', uncoveredShifts })));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /^Approve/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm approve' }));
    expect(await screen.findByRole('link', { name: /2033-04-02/ })).toBeInTheDocument();
  });

  it('relays the server\'s reason when a request is refused', async () => {
    createTimeOffRequest.mockImplementation(() =>
      Promise.reject(new Error('Overlapping time-off request already exists'))
    );
    renderPage();
    await screen.findByText('2033-04-01 → 2033-04-03');
    await userEvent.click(screen.getByRole('button', { name: 'Request' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Overlapping/);
  });
});
