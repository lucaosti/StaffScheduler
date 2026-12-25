/**
 * Tests for ProfileSection (Settings → Work Preferences tab).
 *
 * The working-time limits that apply, read-only. The shift preferences below
 * them have their own test (ShiftPreferencesForm.test.tsx).
 *
 * @author Luca Ostinelli
 */

import { render, screen, fireEvent } from '../../test-utils/renderWithClient';
import ProfileSection from './ProfileSection';
import * as preferencesService from '../../services/preferencesService';
import { ApiError } from '../../services/apiUtils';

jest.mock('../../services/preferencesService', () => ({
  __esModule: true,
  getMyWorkingTimeLimits: jest.fn(),
  getMyShiftPreferences: jest.fn().mockResolvedValue({ success: true, data: { preferences: [] } }),
}));

const getMyWorkingTimeLimits = preferencesService.getMyWorkingTimeLimits as jest.Mock;

beforeEach(() => {
  getMyWorkingTimeLimits.mockResolvedValue({
    success: true,
    data: { maxHoursPerWeek: 36, maxConsecutiveDays: 4, minRestHoursBetweenShifts: 11 },
  });
});

describe('<ProfileSection />', () => {
  it('shows the limits that apply to the caller', async () => {
    render(<ProfileSection />);

    expect(await screen.findByLabelText(/max hours per week/i)).toHaveValue(36);
    expect(screen.getByLabelText(/max consecutive days/i)).toHaveValue(4);
    expect(screen.queryByLabelText(/max hours per day/i)).not.toBeInTheDocument();
  });

  it('shows the daily cap, and that it comes from the contract, when one is set', async () => {
    getMyWorkingTimeLimits.mockResolvedValue({
      success: true,
      data: { maxHoursPerWeek: 36, maxConsecutiveDays: 4, minRestHoursBetweenShifts: 11, maxHoursPerDay: 6 },
    });
    render(<ProfileSection />);

    const cap = await screen.findByLabelText(/max hours per day/i);
    expect(cap).toHaveValue(6);
    expect(cap).toHaveAttribute('readOnly');
    expect(cap).toHaveAccessibleDescription(/set by your contract/i);
  });

  it('says the average the policy allows', async () => {
    getMyWorkingTimeLimits.mockResolvedValue({
      success: true,
      data: {
        maxHoursPerWeek: 60,
        maxConsecutiveDays: 6,
        minRestHoursBetweenShifts: 11,
        averageHours: [{ hours: 48, weeks: 17 }],
      },
    });
    render(<ProfileSection />);
    expect(await screen.findByText('At most 48 hours a week on average, over any 17 weeks.')).toBeInTheDocument();
  });

  /**
   * The limits are hard constraints the optimizer enforces, and legally
   * bounded in most jurisdictions, yet the self-service endpoint is guarded
   * by authentication alone — so they are displayed (they explain what
   * someone can be scheduled for) but never self-edited; changing them
   * requires `preferences.manage`.
   */
  it.each([/max hours per week/i, /max consecutive days/i])(
    'renders %s as read-only so it cannot be self-edited',
    async (label) => {
      render(<ProfileSection />);
      const field = (await screen.findByLabelText(label)) as HTMLInputElement;
      expect(field).toHaveAttribute('readOnly');
      fireEvent.change(field, { target: { value: '99' } });
      expect(field).not.toHaveValue(99);
    }
  );

  it('explains who does set the limits', async () => {
    render(<ProfileSection />);
    expect(await screen.findByRole('note')).toHaveTextContent(/set by your manager/i);
  });

  it('offers the shift preferences, which are the person\'s own to set', async () => {
    render(<ProfileSection />);
    expect(await screen.findByLabelText('Monday, Morning')).toBeEnabled();
    expect(screen.queryByLabelText(/min rest hours/i)).not.toBeInTheDocument();
  });

  it('shows the error when the fetch fails', async () => {
    // A 4xx: ErrorAlert replaces any 5xx text with its generic sentence.
    getMyWorkingTimeLimits.mockRejectedValue(new ApiError('Preferences are unavailable', 403));
    render(<ProfileSection />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Preferences are unavailable');
    expect(screen.queryByLabelText(/max hours per week/i)).not.toBeInTheDocument();
  });
});
