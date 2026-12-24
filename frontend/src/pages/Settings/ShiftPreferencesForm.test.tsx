/**
 * Tests for ShiftPreferencesForm (Settings → Work Preferences tab).
 *
 * @author Luca Ostinelli
 */

import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor } from '../../test-utils/renderWithClient';
import type { ShiftPreferences } from '@staff-scheduler/shared';
import ShiftPreferencesForm from './ShiftPreferencesForm';

let stored: ShiftPreferences;
const mockGet = jest.fn();
const mockSave = jest.fn();
jest.mock('../../services/preferencesService', () => ({
  getMyShiftPreferences: () => mockGet(),
  updateMyShiftPreferences: (body: unknown) => mockSave(body),
}));

const slot = (name: string) => screen.findByLabelText(name);
const save = () => userEvent.click(screen.getByRole('button', { name: /^save$/i }));

describe('<ShiftPreferencesForm />', () => {
  beforeEach(() => {
    stored = { preferences: [{ weekday: 1, timeOfDay: 'morning', wish: 'avoided' }] };
    mockGet.mockReset().mockImplementation(async () => ({ success: true, data: stored }));
    mockSave.mockReset().mockImplementation(async (body: ShiftPreferences) => {
      stored = body;
      return { success: true, data: body };
    });
  });

  it('shows what is stored, and no preference anywhere else', async () => {
    render(<ShiftPreferencesForm />);
    expect(await slot('Monday, Morning')).toHaveValue('avoided');
    expect(await slot('Sunday, Morning')).toHaveValue('');
    expect(screen.getAllByRole('combobox')).toHaveLength(21);
  });

  it('saves the changed list and keeps showing it', async () => {
    render(<ShiftPreferencesForm />);
    await userEvent.selectOptions(await slot('Monday, Morning'), 'preferred');
    await userEvent.selectOptions(await slot('Saturday, Night'), 'avoided');
    await save();

    expect(await screen.findByRole('status')).toHaveTextContent(/saved/i);
    expect(mockSave).toHaveBeenCalledWith({
      preferences: [
        { weekday: 1, timeOfDay: 'morning', wish: 'preferred' },
        { weekday: 6, timeOfDay: 'night', wish: 'avoided' },
      ],
    });
    expect(await slot('Saturday, Night')).toHaveValue('avoided');
  });

  it('keeps a choice that is not saved when the stored list changes, and follows it once saved', async () => {
    const changeOnServer = (preferences: ShiftPreferences['preferences']) => {
      stored = { preferences };
      fireEvent(window, new Event('visibilitychange'));
    };
    render(<ShiftPreferencesForm />);
    await userEvent.selectOptions(await slot('Monday, Morning'), 'preferred');
    changeOnServer([]);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
    await save();
    expect(await screen.findByRole('status')).toHaveTextContent(/saved/i);
    expect(mockSave).toHaveBeenCalledWith({ preferences: [{ weekday: 1, timeOfDay: 'morning', wish: 'preferred' }] });

    changeOnServer([]);
    await waitFor(async () => expect(await slot('Monday, Morning')).toHaveValue(''));
  });

  it('withdraws a preference', async () => {
    render(<ShiftPreferencesForm />);
    await userEvent.selectOptions(await slot('Monday, Morning'), '');
    await save();
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ preferences: [] }));
  });

  it('shows the reason and keeps the choice when the save fails', async () => {
    mockSave.mockRejectedValue(new Error('Connection lost'));
    render(<ShiftPreferencesForm />);
    await userEvent.selectOptions(await slot('Monday, Morning'), 'preferred');
    await save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    expect(await slot('Monday, Morning')).toHaveValue('preferred');
  });

  it('offers no form when the list cannot be read', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    render(<ShiftPreferencesForm />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });
});
