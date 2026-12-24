import { useState } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../test-utils/renderWithClient';
import { todayIso } from '../utils/format';
import ShiftSelect from './ShiftSelect';

const mockGetShifts = jest.fn();
jest.mock('../services/shiftService', () => ({
  getShifts: (...args: unknown[]) => mockGetShifts(...args),
}));

const ok = (data: unknown) => Promise.resolve({ success: true, data });
const shift = { id: 7, startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Emergency' };

const Form = () => {
  const [shiftId, setShiftId] = useState('');
  return <ShiftSelect value={shiftId} onChange={setShiftId} />;
};

describe('<ShiftSelect />', () => {
  it('offers the shifts of the day, and drops the choice when the day changes', async () => {
    mockGetShifts.mockImplementation(({ startDate }) => ok(startDate === '2031-05-01' ? [] : [shift]));
    render(<Form />);
    const option = await screen.findByRole('option', { name: '09:00–17:00 — Emergency' });
    expect(mockGetShifts).toHaveBeenLastCalledWith({ startDate: todayIso(), endDate: todayIso() });
    await userEvent.selectOptions(screen.getByLabelText('Shift'), option);
    expect(screen.getByLabelText('Shift')).toHaveValue('7');

    fireEvent.change(screen.getByLabelText('Day of the shift'), { target: { value: '2031-05-01' } });
    expect(await screen.findByRole('option', { name: 'No shifts on this day' })).toBeInTheDocument();
    expect(mockGetShifts).toHaveBeenLastCalledWith({ startDate: '2031-05-01', endDate: '2031-05-01' });
    expect(screen.getByLabelText('Shift')).toHaveValue('');
  });

  it('says when the shifts cannot be loaded', async () => {
    mockGetShifts.mockRejectedValue(new Error('no connection'));
    render(<Form />);
    expect(await screen.findByText(/no connection/)).toBeInTheDocument();
  });
});
