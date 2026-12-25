/**
 * Tests for PolicyForm: each policy asks for its own value, and only a value
 * the policy applies is sent.
 *
 * @author Luca Ostinelli
 */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PolicyForm from './PolicyForm';

const mockSkills = jest.fn();
jest.mock('../../hooks/useSkills', () => ({ useSkillsQuery: () => mockSkills() }));
jest.mock('../../hooks/useOrg', () => ({
  useOrgUnitsQuery: () => ({ data: { units: [{ id: 4, name: 'Ward A', isActive: true }] } }),
}));
const mockSchedules = jest.fn();
jest.mock('../../hooks/useSchedulePage', () => ({ useSchedulePageData: () => ({ query: mockSchedules() }) }));
jest.mock('../../hooks/useShiftTemplates', () => ({
  useShiftTemplatesQuery: () => ({ data: [{ id: 6, name: 'Night' }] }),
}));

const onCreate = jest.fn();
const add = () => userEvent.click(screen.getByRole('button', { name: 'Add' }));
const pickKey = (key: string) => userEvent.selectOptions(screen.getByLabelText('Key'), key);
const pickScope = (scope: string) => userEvent.selectOptions(screen.getByLabelText('Scope'), scope);
const keys = () =>
  within(screen.getByLabelText('Key')).getAllByRole('option').slice(1).map((option) => option.getAttribute('value'));

describe('<PolicyForm />', () => {
  beforeEach(() => {
    onCreate.mockReset().mockResolvedValue(true);
    mockSkills.mockReturnValue({ data: [{ id: 3, name: 'First aid' }, { id: 4, name: 'Triage' }] });
    mockSchedules.mockReturnValue({ data: { schedules: [{ id: 5, name: 'January' }] } });
    render(<PolicyForm busy={false} onCreate={onCreate} />);
  });

  it.each([
    ['min_rest_hours', 'hours', '11', { hours: 11 }],
    ['max_hours_week', 'hours', '37.5', { hours: 37.5 }],
    ['max_consecutive_days', 'days', '6', { days: 6 }],
  ])('asks for the value of %s in %s', async (key, unit, typed, policyValue) => {
    await pickKey(key);
    expect(screen.getByText(unit)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(`Value (${unit})`), typed);
    await add();

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ scopeType: 'global', scopeId: null, policyKey: key, policyValue })
    );
    await waitFor(() => expect(screen.getByLabelText('Key')).toHaveValue(''));
  });

  it('asks for the hours and the weeks of an average', async () => {
    await pickKey('max_average_hours_week');
    await userEvent.type(screen.getByLabelText('Value (hours)'), '48');
    await userEvent.type(screen.getByLabelText('Value (weeks)'), '53');
    await add();
    expect(await screen.findByText(/52/)).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();

    await userEvent.clear(screen.getByLabelText('Value (weeks)'));
    await userEvent.type(screen.getByLabelText('Value (weeks)'), '17');
    await add();
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: 'max_average_hours_week', policyValue: { hours: 48, weeks: 17 } })
    );
  });

  it('sends no value for a policy that takes none', async () => {
    await pickKey('manual_assignment_locked');
    expect(screen.queryByLabelText(/^Value/)).not.toBeInTheDocument();
    await add();
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: 'manual_assignment_locked', policyValue: {} })
    );
  });

  it('asks for skills by name', async () => {
    await pickKey('skill_required');
    await userEvent.selectOptions(screen.getByLabelText('Required skills'), ['First aid', 'Triage']);
    await add();
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ policyValue: { skillIds: [3, 4] } }));
  });

  it('says when the skills cannot be read', async () => {
    mockSkills.mockReturnValue({ isError: true, error: new Error('No access') });
    await pickKey('skill_required');
    expect(screen.getByRole('alert')).toHaveTextContent('No access');
  });

  it('refuses a value out of range before it is sent', async () => {
    await pickKey('max_hours_week');
    await userEvent.type(screen.getByLabelText('Value (hours)'), '169');
    await add();
    expect(await screen.findByText(/168/)).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('offers the working-time policies only for the global scope', async () => {
    expect(keys()).toEqual([
      'min_rest_hours', 'max_hours_week', 'max_average_hours_week', 'max_average_hours_night', 'max_consecutive_days',
      'required_break', 'manual_assignment_locked', 'skill_required',
    ]);
    expect(within(screen.getByLabelText('Key')).getByText('Minimum rest between shifts')).toBeInTheDocument();

    await pickScope('org_unit');
    expect(keys()).toEqual(['manual_assignment_locked', 'skill_required']);
  });

  it.each([
    ['org_unit', 'Org unit', 'Ward A', 4],
    ['schedule', 'Schedule', 'January', 5],
    ['shift_template', 'Shift template', 'Night', 6],
  ])('asks for the %s by name', async (scopeType, label, name, scopeId) => {
    await pickScope(scopeType);
    await userEvent.selectOptions(screen.getByLabelText(label), name);
    await pickKey('manual_assignment_locked');
    await add();
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ scopeType, scopeId }));
  });

  it('says when the schedules cannot be read', async () => {
    mockSchedules.mockReturnValue({ error: new Error('No access') });
    await pickScope('schedule');
    expect(screen.getByRole('alert')).toHaveTextContent('No access');
  });

  it('drops what the new scope or policy does not take', async () => {
    await pickKey('max_hours_week');
    await userEvent.type(screen.getByLabelText('Value (hours)'), '40');
    await pickKey('min_rest_hours');
    expect(screen.getByLabelText('Value (hours)')).toHaveValue(null);

    await pickScope('org_unit');
    expect(screen.getByLabelText('Key')).toHaveValue('');
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Ward A');
    await pickKey('manual_assignment_locked');
    await pickScope('schedule');
    expect(screen.getByLabelText('Schedule')).toHaveValue('');
    await pickScope('global');
    expect(screen.getByLabelText('Key')).toHaveValue('manual_assignment_locked');
    await add();
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ scopeType: 'global', scopeId: null, policyValue: {} })
    );
  });
});
