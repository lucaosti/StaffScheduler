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

const onCreate = jest.fn();
const add = () => userEvent.click(screen.getByRole('button', { name: 'Add' }));
const pickKey = (key: string) => userEvent.selectOptions(screen.getByLabelText('Key'), key);
const pickScope = (scope: string) => userEvent.selectOptions(screen.getByLabelText('Scope'), scope);
const keys = () =>
  within(screen.getByLabelText('Key')).getAllByRole('option').slice(1).map((option) => option.textContent);

describe('<PolicyForm />', () => {
  beforeEach(() => {
    onCreate.mockReset().mockResolvedValue(true);
    mockSkills.mockReturnValue({ data: [{ id: 3, name: 'First aid' }, { id: 4, name: 'Triage' }] });
    render(<PolicyForm busy={false} onCreate={onCreate} />);
  });

  it.each([
    ['min_rest_hours', 'hours', '11', { hours: 11 }],
    ['max_hours_week', 'hours', '37.5', { hours: 37.5 }],
    ['max_consecutive_days', 'days', '6', { days: 6 }],
  ])('asks for the value of %s in %s', async (key, unit, typed, policyValue) => {
    await pickKey(key);
    expect(screen.getByText(unit)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Value'), typed);
    await add();

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ scopeType: 'global', scopeId: null, policyKey: key, policyValue })
    );
    await waitFor(() => expect(screen.getByLabelText('Key')).toHaveValue(''));
  });

  it('sends no value for a policy that takes none', async () => {
    await pickKey('manual_assignment_locked');
    expect(screen.queryByLabelText('Value')).not.toBeInTheDocument();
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
    await userEvent.type(screen.getByLabelText('Value'), '169');
    await add();
    expect(await screen.findByText(/168/)).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('offers the working-time policies only for the global scope', async () => {
    expect(keys()).toEqual([
      'min_rest_hours', 'max_hours_week', 'max_consecutive_days', 'manual_assignment_locked', 'skill_required',
    ]);
    expect(screen.getByPlaceholderText('Scope id')).toBeDisabled();

    await pickScope('org_unit');
    expect(keys()).toEqual(['manual_assignment_locked', 'skill_required']);
    await userEvent.type(screen.getByPlaceholderText('Scope id'), '4');
    await pickKey('manual_assignment_locked');
    await add();
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ scopeType: 'org_unit', scopeId: 4 }));
  });

  it('drops what the new scope or policy does not take', async () => {
    await pickKey('max_hours_week');
    await userEvent.type(screen.getByLabelText('Value'), '40');
    await pickKey('min_rest_hours');
    expect(screen.getByLabelText('Value')).toHaveValue(null);

    await pickScope('org_unit');
    expect(screen.getByLabelText('Key')).toHaveValue('');
    await userEvent.type(screen.getByPlaceholderText('Scope id'), '4');
    await pickKey('manual_assignment_locked');
    await pickScope('global');
    expect(screen.getByLabelText('Key')).toHaveValue('manual_assignment_locked');
    await add();
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ scopeType: 'global', scopeId: null, policyValue: {} })
    );
  });
});
