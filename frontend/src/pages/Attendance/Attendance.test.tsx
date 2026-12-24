/**
 * Attendance page tests: clock-in/out, the manager approval queue, and the
 * cost panel — the three daily-use pieces #562 found with zero coverage.
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import { todayIso } from '../../utils/format';
import Attendance from './Attendance';

const okResponse = <T,>(data: T) => Promise.resolve({ success: true as const, data });

const mockUseAuth = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockUseAuth(),
}));

const getAttendanceRecords = jest.fn();
const getCostEstimate = jest.fn();
const clockIn = jest.fn();
const clockOut = jest.fn();
const approveAttendance = jest.fn();
const rejectAttendance = jest.fn();
const correctAttendance = jest.fn();
const addAttendance = jest.fn();

jest.mock('../../services/employeeService', () => ({
  getEmployees: () =>
    okResponse([
      { id: 9, firstName: 'Rita', lastName: 'Reviewer', isActive: true },
      { id: 3, firstName: 'Paolo', lastName: 'Forgetful', isActive: true },
    ]),
}));

jest.mock('../../services/attendanceService', () => ({
  __esModule: true,
  getAttendanceRecords: (...a: unknown[]) => getAttendanceRecords(...a),
  getCostEstimate: (...a: unknown[]) => getCostEstimate(...a),
  clockIn: (...a: unknown[]) => clockIn(...a),
  clockOut: (...a: unknown[]) => clockOut(...a),
  approveAttendance: (...a: unknown[]) => approveAttendance(...a),
  rejectAttendance: (...a: unknown[]) => rejectAttendance(...a),
  correctAttendance: (...a: unknown[]) => correctAttendance(...a),
  addAttendance: (...a: unknown[]) => addAttendance(...a),
}));

let mockModules: string[] = [];
jest.mock('../../services/moduleService', () => ({
  listEnabledModules: () => Promise.resolve({ success: true, data: mockModules }),
}));

jest.mock('../../services/settingsService', () => ({
  getCurrency: () => Promise.resolve({ success: true, data: { currency: 'EUR' } }),
}));

// Has its own test file.
jest.mock('./Timesheets', () => ({ __esModule: true, default: () => null }));

const record = (over: Record<string, unknown> = {}) => ({
  id: 1,
  userId: 5,
  clockIn: '2033-04-01T09:00:00.000Z',
  clockOut: null,
  status: 'pending',
  createdAt: '2033-04-01T09:00:00.000Z',
  updatedAt: '2033-04-01T09:00:00.000Z',
  ...over,
});

/** Answers the review query (the one filtered by status) with `records`. */
const reviewQueue = (...records: unknown[]) =>
  getAttendanceRecords.mockImplementation((filters: { status?: string }) => okResponse(filters.status ? records : []));

const ordinaryUser = { user: { id: 5, permissions: [] } };
const approverUser = { user: { id: 9, permissions: ['attendance.approve', 'attendance.read'] } };

beforeEach(() => {
  mockModules = ['budgets'];
  mockUseAuth.mockReturnValue(ordinaryUser);
  getAttendanceRecords.mockReset().mockImplementation(() => okResponse([]));
  getCostEstimate.mockReset().mockImplementation(() =>
    okResponse({
      startDate: '2033-03-01', endDate: '2033-04-01', departmentId: null,
      plannedHours: 40, plannedCost: 800, actualHours: 38, actualCost: 760,
    })
  );
  clockIn.mockReset().mockImplementation(() => okResponse(record({ status: 'pending' })));
  clockOut.mockReset().mockImplementation(() => okResponse(record({ clockOut: '2033-04-01T17:00:00.000Z' })));
  approveAttendance.mockReset().mockImplementation(() => okResponse(record({ status: 'approved' })));
  rejectAttendance.mockReset().mockImplementation(() => okResponse(record({ status: 'rejected' })));
  correctAttendance.mockReset().mockImplementation(() => okResponse(record()));
});

describe('<Attendance />', () => {
  it('shows "Not clocked in" and clocks in on click, for a caller with no open record', async () => {
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    render(<Attendance />);

    expect(await screen.findByText(/not clocked in/i)).toBeInTheDocument();
    const clockButton = screen.getByRole('button', { name: /clock in/i });

    await userEvent.click(clockButton);

    await waitFor(() => expect(clockIn).toHaveBeenCalled());
  });

  it('shows "Clocked in at ..." and clocks out on click, when a record has no clockOut yet', async () => {
    getAttendanceRecords.mockImplementation(() => okResponse([record({ id: 42 })]));
    render(<Attendance />);

    expect(await screen.findByText(/clocked in at/i)).toBeInTheDocument();
    const clockButton = screen.getByRole('button', { name: /clock out/i });

    await userEvent.click(clockButton);

    await waitFor(() => expect(clockOut).toHaveBeenCalledWith(42));
  });

  it('sends the device location on clock-in when geolocation succeeds', async () => {
    const getCurrentPosition = jest.fn((success: PositionCallback) =>
      success({ coords: { latitude: 45.07, longitude: 7.68 } } as GeolocationPosition)
    );
    Object.defineProperty(global.navigator, 'geolocation', {
      value: { getCurrentPosition },
      configurable: true,
    });
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    render(<Attendance />);

    await userEvent.click(await screen.findByRole('button', { name: /clock in/i }));

    await waitFor(() => expect(clockIn).toHaveBeenCalledWith(undefined, { latitude: 45.07, longitude: 7.68 }));

    delete (global.navigator as { geolocation?: unknown }).geolocation;
  });

  it('clocks in with no location when geolocation is denied or unavailable', async () => {
    Object.defineProperty(global.navigator, 'geolocation', {
      value: undefined,
      configurable: true,
    });
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    render(<Attendance />);

    await userEvent.click(await screen.findByRole('button', { name: /clock in/i }));

    await waitFor(() => expect(clockIn).toHaveBeenCalledWith(undefined, undefined));
  });

  it('shows a failed clock-in as an inline error, not a silent no-op', async () => {
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    clockIn.mockRejectedValue(new Error('Already clocked in elsewhere'));
    render(<Attendance />);

    await userEvent.click(await screen.findByRole('button', { name: /clock in/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/already clocked in elsewhere/i);
  });

  it('lists the caller\'s own recent punches with their status', async () => {
    getAttendanceRecords.mockImplementation(() =>
      okResponse([record({ id: 1, status: 'approved', clockOut: '2033-04-01T17:00:00.000Z' })])
    );
    render(<Attendance />);

    const table = await screen.findByRole('table');
    expect(within(table).getByText(/approved/i)).toBeInTheDocument();
  });

  it('does not fetch or show the approval queue for a caller without attendance.approve', async () => {
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    render(<Attendance />);

    await screen.findByText(/not clocked in/i);
    expect(screen.queryByText(/punches to review/i)).not.toBeInTheDocument();
    expect(getAttendanceRecords).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
  });

  it('does not fetch or show the cost panel for a caller without attendance.read', async () => {
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    render(<Attendance />);

    await screen.findByText(/not clocked in/i);
    expect(screen.queryByText(/labor cost/i)).not.toBeInTheDocument();
    expect(getCostEstimate).not.toHaveBeenCalled();
  });

  describe('as an approver (attendance.approve + attendance.read)', () => {
    beforeEach(() => {
      mockUseAuth.mockReturnValue(approverUser);
    });

    it('shows the pending queue and approves a record on click', async () => {
      reviewQueue(record({ id: 7, userId: 3 }));
      render(<Attendance />);

      expect(await screen.findByText(/punches to review/i)).toBeInTheDocument();
      await userEvent.click(await screen.findByRole('button', { name: /approve record 7/i }));

      await waitFor(() => expect(approveAttendance).toHaveBeenCalledWith(7));
    });

    it('rejects a record on click', async () => {
      reviewQueue(record({ id: 8, userId: 3 }));
      render(<Attendance />);

      await userEvent.click(await screen.findByRole('button', { name: /reject record 8/i }));

      await waitFor(() => expect(rejectAttendance).toHaveBeenCalledWith(8));
    });

    it('says so when the queue is empty', async () => {
      reviewQueue();
      render(<Attendance />);

      expect(await screen.findByText(/no records with this status/i)).toBeInTheDocument();
    });

    it('corrects a forgotten clock-out, keeping the untouched clock-in to the second', async () => {
      reviewQueue(record({ id: 7, userId: 3, clockIn: '2033-04-01T09:00:42.000Z' }));
      render(<Attendance />);

      await userEvent.click(await screen.findByRole('button', { name: /correct record 7/i }));
      const dialog = within(screen.getByRole('dialog'));
      fireEvent.change(dialog.getByLabelText(/clock out/i), { target: { value: '2033-04-01T18:30' } });
      await userEvent.type(dialog.getByLabelText(/reason/i), 'Forgot to clock out');
      await userEvent.click(dialog.getByRole('button', { name: /save/i }));

      await waitFor(() =>
        expect(correctAttendance).toHaveBeenCalledWith(7, {
          clockIn: '2033-04-01T09:00:42.000Z',
          clockOut: new Date('2033-04-01T18:30').toISOString(),
          reason: 'Forgot to clock out',
        })
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('adds the record of a person who forgot to punch, but not one of their own', async () => {
      addAttendance.mockImplementation(() => okResponse(record({ id: 12, userId: 3 })));
      render(<Attendance />);

      await userEvent.click(await screen.findByRole('button', { name: /add a missing punch/i }));
      const dialog = within(screen.getByRole('dialog'));
      await dialog.findByRole('option', { name: 'Paolo Forgetful' });
      expect(dialog.queryByRole('option', { name: 'Rita Reviewer' })).not.toBeInTheDocument();
      await userEvent.selectOptions(dialog.getByLabelText(/person/i), '3');
      fireEvent.change(dialog.getByLabelText(/clock in/i), { target: { value: '2033-04-01T09:00' } });
      fireEvent.change(dialog.getByLabelText(/clock out/i), { target: { value: '2033-04-01T17:00' } });
      await userEvent.type(dialog.getByLabelText(/reason/i), 'Forgot to punch');
      await userEvent.click(dialog.getByRole('button', { name: /save/i }));

      await waitFor(() =>
        expect(addAttendance).toHaveBeenCalledWith({
          userId: 3,
          clockIn: new Date('2033-04-01T09:00').toISOString(),
          clockOut: new Date('2033-04-01T17:00').toISOString(),
          reason: 'Forgot to punch',
        })
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('keeps the form open and shows why a correction was refused', async () => {
      reviewQueue(record({ id: 7, userId: 3, clockOut: '2033-04-01T17:00:00.000Z' }));
      correctAttendance.mockRejectedValue(new Error('These times overlap another attendance record of this person'));
      render(<Attendance />);

      await userEvent.click(await screen.findByRole('button', { name: /correct record 7/i }));
      const dialog = within(screen.getByRole('dialog'));
      await userEvent.type(dialog.getByLabelText(/reason/i), 'Wrong time');
      await userEvent.click(dialog.getByRole('button', { name: /save/i }));

      expect(await dialog.findByRole('alert')).toHaveTextContent(/overlap another attendance record/i);
    });

    it('lists approved records on request, with correction as the only action', async () => {
      reviewQueue(record({ id: 7, userId: 3, status: 'approved', clockOut: '2033-04-01T17:00:00.000Z' }));
      render(<Attendance />);

      await userEvent.selectOptions(await screen.findByRole('combobox', { name: /status/i }), 'approved');

      await waitFor(() => expect(getAttendanceRecords).toHaveBeenCalledWith({ status: 'approved', startDate: todayIso(-30) }));
      expect(await screen.findByRole('button', { name: /correct record 7/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /approve record 7/i })).not.toBeInTheDocument();
    });

    it('renders the planned vs. actual labor cost panel', async () => {
      render(<Attendance />);

      expect(await screen.findByText(/labor cost/i)).toBeInTheDocument();
      expect(await screen.findByText('€800.00')).toBeInTheDocument();
      expect(screen.getByText('€760.00')).toBeInTheDocument();
    });

    it('asks for no estimate while the budgets module is off', async () => {
      mockModules = [];
      render(<Attendance />);

      await screen.findByText(/not clocked in/i);
      expect(screen.queryByText(/labor cost/i)).not.toBeInTheDocument();
      expect(getCostEstimate).not.toHaveBeenCalled();
    });

    it('hides the cost panel rather than showing an error when the estimate fails', async () => {
      getCostEstimate.mockImplementation(() => Promise.reject(new Error('Not found')));
      render(<Attendance />);

      await waitFor(() => expect(getCostEstimate).toHaveBeenCalled());
      expect(screen.queryByText(/labor cost/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('opens on the last month, exports the dates on the page, and still shows an older open record (#1215)', async () => {
    getAttendanceRecords.mockImplementation((filters: { open?: boolean }) => okResponse(filters.open ? [record({ id: 42 })] : []));
    mockUseAuth.mockReturnValue(approverUser);
    render(<Attendance />);

    expect(await screen.findByText(/clocked in at/i)).toBeInTheDocument();
    expect(getAttendanceRecords).toHaveBeenCalledWith({ userId: 9, startDate: todayIso(-30) });
    // A punch that waits for a decision shows whatever its date.
    expect(getAttendanceRecords).toHaveBeenCalledWith({ status: 'pending' });

    fireEvent.change(screen.getAllByLabelText('From')[0], { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getAllByLabelText('To')[0], { target: { value: '2026-01-31' } });
    const dates = { startDate: '2026-01-01', endDate: '2026-01-31' };
    await waitFor(() => expect(getAttendanceRecords).toHaveBeenCalledWith({ userId: 9, ...dates }));
    expect(screen.getByRole('link', { name: /export csv/i })).toHaveAttribute(
      'href',
      expect.stringContaining('startDate=2026-01-01&endDate=2026-01-31')
    );
  });

  it('disables the CSV export when there are no records to export', async () => {
    // A disabled ExportCsvLink renders as a <button disabled> — a disabled
    // anchor is still clickable, so the disabled state cannot be an <a>.
    getAttendanceRecords.mockImplementation(() => okResponse([]));
    render(<Attendance />);

    await screen.findByText(/not clocked in/i);
    expect(screen.getByRole('button', { name: /export csv/i })).toBeDisabled();
  });

  it('enables the CSV export as a real link once there are records', async () => {
    getAttendanceRecords.mockImplementation(() => okResponse([record({ clockOut: '2033-04-01T17:00:00.000Z' })]));
    render(<Attendance />);

    const link = await screen.findByRole('link', { name: /export csv/i });
    expect(link).toHaveAttribute('href', expect.stringContaining('/attendance/export'));
  });
});
