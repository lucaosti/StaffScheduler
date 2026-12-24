/**
 * The employee field-rules admin panel.
 *
 * The case with the most weight is the always-required fields. The server forces `email`,
 * `firstName`, `lastName` required no matter what a policy says; the panel must
 * show that as a disabled, explained control rather than a toggle that looks
 * live and is silently ignored.
 *
 * @author Luca Ostinelli
 */

import { render, screen, waitFor, within, fireEvent } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import FieldPolicySection from './FieldPolicySection';

const mockList = jest.fn();
const mockSave = jest.fn();
const mockDelete = jest.fn();

jest.mock('../../services/fieldPolicyService', () => ({
  listFieldPolicies: (...args: unknown[]) => mockList(...args),
  saveFieldPolicy: (...args: unknown[]) => mockSave(...args),
  deleteFieldPolicy: (...args: unknown[]) => mockDelete(...args),
}));

const policy = (over: Record<string, unknown> = {}) => ({
  fieldKey: 'phone',
  isRequired: false,
  editPermission: null,
  minLength: null,
  maxLength: null,
  minValue: null,
  maxValue: null,
  pattern: null,
  allowedValues: null,
  helpText: null,
  ...over,
});

const fieldSet = (over: Record<string, unknown> = {}) => ({
  data: {
    policies: [],
    governableCoreFields: ['email', 'firstName', 'lastName', 'phone', 'position'],
    permissionCodes: ['settings.manage', 'user.manage'],
    ...over,
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockList.mockResolvedValue(fieldSet());
  mockSave.mockResolvedValue({ success: true });
  mockDelete.mockResolvedValue({ success: true });
});

describe('<FieldPolicySection />', () => {
  it('lists the governable fields the server sent, not a hard-coded set', async () => {
    mockList.mockResolvedValue(fieldSet({ governableCoreFields: ['email', 'badgeNumber'] }));
    render(<FieldPolicySection />);

    expect(await screen.findByText('badgeNumber')).toBeInTheDocument();
    expect(screen.queryByText('phone')).not.toBeInTheDocument();
  });

  it('shows an always-required field as a disabled, explained switch', async () => {
    render(<FieldPolicySection />);
    await screen.findByText('email');

    const rows = screen.getAllByRole('row');
    const emailRow = rows.find((row) => row.textContent?.includes('email'));
    expect(emailRow).toHaveTextContent('always');

    await userEvent.click(screen.getAllByRole('button', { name: /add rule|edit/i })[0]);
    const toggle = screen.getByLabelText('Required') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(true);
  });

  it('shows no rule for a field that has none, and "Add rule"', async () => {
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'));
    expect(phoneRow).toHaveTextContent('no rule');
    expect(phoneRow?.querySelector('button')).toHaveTextContent('Add rule');
  });

  it('saves a new rule', async () => {
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Add rule' }));

    await userEvent.click(screen.getByLabelText('Required'));
    await userEvent.type(screen.getByLabelText(/message shown/i), 'We need a number to reach you.');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          fieldKey: 'phone',
          isRequired: true,
          helpText: 'We need a number to reach you.',
        })
      )
    );
  });

  it('parses a comma-separated vocabulary into a list', async () => {
    render(<FieldPolicySection />);
    await screen.findByText('position');

    const rows = screen.getAllByRole('row');
    const positionRow = rows.find((row) => row.textContent?.includes('position'))!;
    await userEvent.click(within(positionRow).getByRole('button', { name: 'Add rule' }));

    await userEvent.type(screen.getByLabelText(/permitted values/i), 'Nurse, Doctor , Porter');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({ allowedValues: ['Nurse', 'Doctor', 'Porter'] })
      )
    );
  });

  it('treats an empty numeric field as no rule rather than zero', async () => {
    mockList.mockResolvedValue(fieldSet({ policies: [policy({ minLength: 5 })] }));
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Edit' }));

    await userEvent.clear(screen.getByLabelText('Min length'));
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ minLength: null }))
    );
  });

  it('relays a save failure instead of pretending it worked', async () => {
    mockSave.mockRejectedValue(new Error('Pattern is not a valid regular expression'));
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Add rule' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/not a valid regular expression/);
  });

  it('asks before removing', async () => {
    mockList.mockResolvedValue(fieldSet({ policies: [policy({ isRequired: true })] }));
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false);
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Remove' }));

    expect(confirmSpy.mock.calls[0][0]).toMatch(/remove the rule for phone/i);
    expect(mockDelete).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('removes the rule once confirmed', async () => {
    mockList.mockResolvedValue(fieldSet({ policies: [policy({ isRequired: true })] }));
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('phone'));
  });

  it('surfaces a load failure', async () => {
    mockList.mockRejectedValue(new Error('boom'));
    render(<FieldPolicySection />);
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
  });

  it('saves every optional constraint the form exposes', async () => {
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Add rule' }));

    await userEvent.selectOptions(screen.getByLabelText(/changing it needs/i), 'user.manage');
    await userEvent.type(screen.getByLabelText('Max length'), '20');
    await userEvent.type(screen.getByLabelText('Min value'), '1');
    await userEvent.type(screen.getByLabelText('Max value'), '99');
    fireEvent.change(screen.getByLabelText('Pattern'), { target: { value: '^[0-9]+$' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          editPermission: 'user.manage',
          maxLength: 20,
          minValue: 1,
          maxValue: 99,
          pattern: '^[0-9]+$',
        })
      )
    );
  });

  it('shows a stored permission that no longer exists instead of no restriction', async () => {
    mockList.mockResolvedValue(fieldSet({ policies: [policy({ editPermission: 'payroll.manage' })] }));
    render(<FieldPolicySection />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText(/changing it needs/i)).toHaveValue('payroll.manage');
  });

  it('cancelling the editor discards the draft without saving', async () => {
    render(<FieldPolicySection />);
    await screen.findByText('phone');

    const rows = screen.getAllByRole('row');
    const phoneRow = rows.find((row) => row.textContent?.includes('phone'))!;
    await userEvent.click(within(phoneRow).getByRole('button', { name: 'Add rule' }));
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('button', { name: 'Save rule' })).not.toBeInTheDocument();
    expect(mockSave).not.toHaveBeenCalled();
  });
});
