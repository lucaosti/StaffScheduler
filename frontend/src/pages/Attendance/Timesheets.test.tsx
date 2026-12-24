/**
 * Timesheets section: reading the hours of a unit, closing and reopening.
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import Timesheets from './Timesheets';
import { closePeriod, getClosedPeriods, getTimesheet, reopenPeriod } from '../../services/attendanceService';

jest.mock('../../services/attendanceService', () => ({
  __esModule: true,
  getTimesheet: jest.fn(),
  getClosedPeriods: jest.fn(),
  closePeriod: jest.fn(),
  reopenPeriod: jest.fn(),
}));
jest.mock('../../services/orgService', () => ({
  __esModule: true,
  listUnits: jest.fn(async () => ({ success: true, data: [{ id: 3, name: 'Emergency' }] })),
  getTree: jest.fn(async () => ({ success: true, data: [] })),
}));

const line = {
  userId: 7, fullName: 'Anna Demo', ordinaryHours: 40, overtimeHours: 5.5, totalHours: 45.5, nightHours: 8, sundayHours: 6,
};
const closed = {
  id: 5, orgUnitId: 3, orgUnitName: 'Emergency', startDate: '2026-07-01', endDate: '2026-07-31', closedBy: 9, closedAt: 'x',
};

const answer = (mock: unknown, data: unknown) => (mock as jest.Mock).mockResolvedValue({ success: true, data });

/** Chooses the unit and July 2026. */
const choosePeriod = async () => {
  await screen.findByRole('option', { name: 'Emergency' });
  fireEvent.change(screen.getByLabelText('First day'), { target: { value: '2026-07-01' } });
  fireEvent.change(screen.getByLabelText('Last day'), { target: { value: '2026-07-31' } });
  await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Emergency');
};

beforeEach(() => {
  jest.clearAllMocks();
  answer(getTimesheet, { closedPeriodId: null, pendingRecords: 0, lines: [line] });
  answer(getClosedPeriods, []);
  answer(closePeriod, closed);
  answer(reopenPeriod, undefined);
});

it('shows the hours by category of the chosen unit and closes the period', async () => {
  render(<Timesheets canClose />);
  expect(getTimesheet).not.toHaveBeenCalled();
  await choosePeriod();

  const row = (await screen.findByText('Anna Demo')).closest('tr')!;
  expect(within(row).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
    'Anna Demo', '40.00', '5.50', '45.50', '8.00', '6.00',
  ]);

  await userEvent.click(screen.getByRole('button', { name: 'Close period' }));
  await waitFor(() =>
    expect((closePeriod as jest.Mock).mock.calls[0][0]).toEqual({ orgUnitId: 3, startDate: '2026-07-01', endDate: '2026-07-31' })
  );
});

it('says how many records are pending and why closing was refused', async () => {
  answer(getTimesheet, { closedPeriodId: null, pendingRecords: 2, lines: [line] });
  (closePeriod as jest.Mock).mockRejectedValue(new Error('Approve or reject the 2 pending attendance records of this period first'));
  render(<Timesheets canClose />);
  await choosePeriod();

  expect(await screen.findByText(/waiting for approval: 2/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Close period' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/2 pending attendance records/);
});

it('exports a closed period and reopens it after a confirmation', async () => {
  answer(getClosedPeriods, [closed]);
  render(<Timesheets canClose />);

  const item = (await screen.findByRole('button', { name: 'Reopen' })).closest('li')!;
  expect(within(item).getByRole('link', { name: /export csv/i })).toHaveAttribute(
    'href',
    expect.stringMatching(/\/attendance\/periods\/5\/export$/)
  );

  await userEvent.click(within(item).getByRole('button', { name: 'Reopen' }));
  expect(reopenPeriod).not.toHaveBeenCalled();
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reopen' }));
  await waitFor(() => expect((reopenPeriod as jest.Mock).mock.calls[0][0]).toBe(5));
});

it('cannot close a closed period, nor anything without the permission', async () => {
  answer(getTimesheet, { closedPeriodId: 5, pendingRecords: 0, lines: [line] });
  const { unmount } = render(<Timesheets canClose />);
  await choosePeriod();
  await screen.findByText('Anna Demo');
  expect(screen.getByRole('button', { name: 'Close period' })).toBeDisabled();
  unmount();

  answer(getClosedPeriods, [closed]);
  render(<Timesheets canClose={false} />);
  expect(await screen.findByRole('link', { name: /export csv/i })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Close period' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();
});
