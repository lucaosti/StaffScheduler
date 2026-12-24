/**
 * RetentionSection (Settings → System): reading and saving how long records
 * are kept.
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../../test-utils/renderWithClient';
import RetentionSection from './RetentionSection';

const getRetention = jest.fn();
const updateRetention = jest.fn();
jest.mock('../../services/settingsService', () => ({
  getRetention: () => getRetention(),
  updateRetention: (key: string, value: string) => updateRetention(key, value),
}));

const attendance = () => screen.findByLabelText('Attendance records of closed periods (months)');
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  getRetention.mockReset().mockResolvedValue({
    success: true,
    data: [
      { key: 'notifications_months', value: '6' },
      { key: 'attendance_months', value: '0' },
      { key: 'time_off_months', value: '0' },
    ],
  });
  updateRetention.mockReset().mockResolvedValue({ success: true });
});

it('shows the stored periods and saves a change', async () => {
  render(<RetentionSection />);
  await waitFor(() => expect(screen.getByLabelText('Notifications and sent messages (months)')).toHaveValue(6));
  await userEvent.clear(await attendance());
  await userEvent.type(await attendance(), '24');
  await save();

  expect(await screen.findByText('Retention periods saved.')).toBeInTheDocument();
  expect(updateRetention).toHaveBeenCalledWith('attendance_months', '24');
  expect(updateRetention).toHaveBeenCalledWith('notifications_months', '6');
});

it('keeps a period that is not saved when the stored ones change, and follows them once saved', async () => {
  render(<RetentionSection />);
  await userEvent.clear(await attendance());
  await userEvent.type(await attendance(), '24');
  getRetention.mockResolvedValue({ success: true, data: [{ key: 'notifications_months', value: '3' }] });
  fireEvent(window, new Event('visibilitychange'));

  await waitFor(() => expect(screen.getByLabelText('Notifications and sent messages (months)')).toHaveValue(3));
  expect(await attendance()).toHaveValue(24);

  await save();
  expect(await screen.findByText('Retention periods saved.')).toBeInTheDocument();
  getRetention.mockResolvedValue({ success: true, data: [{ key: 'attendance_months', value: '36' }] });
  fireEvent(window, new Event('visibilitychange'));
  await waitFor(async () => expect(await attendance()).toHaveValue(36));
});

it.each(['', '241', '1.5'])('refuses %p months', async (months) => {
  render(<RetentionSection />);
  await userEvent.clear(await attendance());
  if (months) await userEvent.type(await attendance(), months);
  await save();

  expect(await screen.findByText('Enter a whole number from 0 to 240.')).toBeInTheDocument();
  expect(updateRetention).not.toHaveBeenCalled();
});

it('shows the reason when the save fails', async () => {
  updateRetention.mockRejectedValue(new Error('Permission denied'));
  render(<RetentionSection />);
  await attendance();
  await save();
  expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied');
});
