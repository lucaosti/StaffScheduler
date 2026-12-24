/**
 * Tests for ModulesSection (Settings → Modules tab, admin only).
 *
 * @author Luca Ostinelli
 */

import { screen, waitFor, within } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import ModulesSection from './ModulesSection';
import { useEnabledModules } from '../../hooks/useModules';

const mockListModules = jest.fn();
const mockListEnabledModules = jest.fn();
const mockSetModuleEnabled = jest.fn();

jest.mock('../../services/moduleService', () => ({
  listModules: () => mockListModules(),
  listEnabledModules: () => mockListEnabledModules(),
  setModuleEnabled: (code: string, isEnabled: boolean, justification?: string) =>
    mockSetModuleEnabled(code, isEnabled, justification),
}));

const MODULES = [
  { id: 1, code: 'scheduling', name: 'Scheduling', description: 'Core scheduling', isEnabled: true, updatedAt: '2024-01-01' },
  { id: 2, code: 'audit', name: 'Audit', description: 'Audit logging', isEnabled: false, updatedAt: '2024-01-01' },
];

beforeEach(() => {
  mockListModules.mockResolvedValue({ success: true, data: MODULES });
  mockSetModuleEnabled.mockResolvedValue({ success: true, data: { ...MODULES[1], isEnabled: true } });
});

afterEach(() => jest.clearAllMocks());

describe('<ModulesSection />', () => {
  it('shows a loading spinner initially', () => {
    render(<ModulesSection />);
    expect(screen.getByRole('status', { hidden: true })).toBeInTheDocument();
  });

  it('renders the module list after loading', async () => {
    render(<ModulesSection />);
    expect(await screen.findByText('Scheduling')).toBeInTheDocument();
    expect(screen.getByText('Audit')).toBeInTheDocument();
    expect(screen.getByText('scheduling')).toBeInTheDocument();
  });

  it('shows correct enabled/disabled badges', async () => {
    render(<ModulesSection />);
    await screen.findByText('Scheduling');

    const rows = screen.getAllByRole('row');
    // first is header row
    const schedulingRow = rows[1];
    expect(within(schedulingRow).getByText('Enabled')).toBeInTheDocument();
    const auditRow = rows[2];
    expect(within(auditRow).getByText('Disabled')).toBeInTheDocument();
  });

  it('opens the justification modal when Disable is clicked', async () => {
    render(<ModulesSection />);
    await screen.findByText('Scheduling');

    await userEvent.click(screen.getByRole('button', { name: /disable module scheduling/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /disable module/i })).toBeInTheDocument();
  });

  it('calls setModuleEnabled with the correct args when confirmed', async () => {
    render(<ModulesSection />);
    await screen.findByText('Audit');

    await userEvent.click(screen.getByRole('button', { name: /enable module audit/i }));

    const textarea = screen.getByLabelText(/justification/i);
    await userEvent.type(textarea, 'Needed for compliance');

    await userEvent.click(screen.getByRole('button', { name: /^enable$/i }));

    expect(mockSetModuleEnabled).toHaveBeenCalledWith('audit', true, 'Needed for compliance');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText(/'audit' enabled/i)).toBeInTheDocument();
  });

  it('updates what the rest of the app sees, without a reload', async () => {
    const Menu = () => <p>{useEnabledModules().isModuleOn('audit') ? 'audit on' : 'audit off'}</p>;
    mockListEnabledModules
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValue({ success: true, data: ['audit'] });
    render(<><Menu /><ModulesSection /></>);
    await waitFor(() => expect(mockListEnabledModules).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('audit off')).toBeInTheDocument();

    await userEvent.click(await screen.findByRole('button', { name: /enable module audit/i }));
    await userEvent.click(screen.getByRole('button', { name: /^enable$/i }));

    expect(await screen.findByText('audit on')).toBeInTheDocument();
  });

  it('cancels the modal without calling the API', async () => {
    render(<ModulesSection />);
    await screen.findByText('Scheduling');

    await userEvent.click(screen.getByRole('button', { name: /disable module scheduling/i }));
    // Click the text "Cancel" button (not the × close button)
    const cancelBtn = screen.getAllByRole('button', { name: /cancel/i })[0];
    await userEvent.click(cancelBtn);

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockSetModuleEnabled).not.toHaveBeenCalled();
  });

  it('shows error when setModuleEnabled fails', async () => {
    mockSetModuleEnabled.mockRejectedValue(new Error('Permission denied'));
    render(<ModulesSection />);
    await screen.findByText('Audit');

    await userEvent.click(screen.getByRole('button', { name: /enable module audit/i }));
    await userEvent.click(screen.getByRole('button', { name: /^enable$/i }));

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(await screen.findByText(/permission denied/i)).toBeInTheDocument();
  });

  it('shows error when listModules fails', async () => {
    mockListModules.mockRejectedValue(new Error('Network error'));
    render(<ModulesSection />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(await screen.findByText(/network error/i)).toBeInTheDocument();
  });
});
