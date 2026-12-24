/**
 * Tests for ProfileSection (Settings → Work Preferences tab).
 *
 * The tab used to offer an editable minimum-rest field and three preferred
 * shift checkboxes behind a "Save Work Settings" button that did nothing and
 * then reported "Work preferences saved successfully" (#843): neither value
 * has anywhere to be stored. What remains is the
 * working-time limits that apply, read-only.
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

  it('offers nothing it cannot store, and no save that would claim it did', async () => {
    render(<ProfileSection />);
    await screen.findByLabelText(/max hours per week/i);

    expect(screen.queryByLabelText(/min rest hours/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/day shift/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
  });

  it('shows the error when the fetch fails', async () => {
    // A 4xx: ErrorAlert replaces any 5xx text with its generic sentence.
    getMyWorkingTimeLimits.mockRejectedValue(new ApiError('Preferences are unavailable', 403));
    render(<ProfileSection />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Preferences are unavailable');
    expect(screen.queryByLabelText(/max hours per week/i)).not.toBeInTheDocument();
  });
});
