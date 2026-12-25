import { screen, waitFor, within, fireEvent } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { createShiftBody, updateShiftBody } from '@staff-scheduler/shared';
import { ApiError } from '../../services/apiUtils';
import { todayIso } from '../../utils/format';

const mockGetShifts = jest.fn();
const mockGetShift = jest.fn();
const mockCreateShift = jest.fn();
const mockUpdateShift = jest.fn();
const mockDeleteShift = jest.fn();
const mockGetShiftTemplates = jest.fn();

const mockGetSchedules = jest.fn();
const mockGetDepartments = jest.fn();

// The page reads the caller's permissions to decide whether to offer the
// staffing action, so it needs the auth context. Declared here rather than
// wrapping in a real provider: these tests are about the shift list, and a
// provider would drag login state into every one of them.
let permissions: string[] = ['assignment.manage'];
// #844 re-review: the Shifts views show what a Generate changes, so they too
// refresh once a job abandoned on the Schedule page has finished.
const mockFinishedOptimizationRefresh = jest.fn();
jest.mock('../../hooks/useSchedulePage', () => ({
  ...jest.requireActual('../../hooks/useSchedulePage'),
  useFinishedOptimizationRefresh: () => mockFinishedOptimizationRefresh(),
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, permissions } }),
}));

jest.mock('../../services/assignmentService', () => ({
  __esModule: true,
  getAssignments: jest.fn(() => Promise.resolve({ success: true, data: [] })),
  getAvailableEmployees: jest.fn(() => Promise.resolve({ success: true, data: [] })),
  createAssignment: jest.fn(),
  deleteAssignment: jest.fn(),
  confirmAssignment: jest.fn(),
  declineAssignment: jest.fn(),
  completeAssignment: jest.fn(),
}));

jest.mock('../../services/shiftService', () => ({
  __esModule: true,
  getShifts: (...args: unknown[]) => mockGetShifts(...args),
  getShift: (...args: unknown[]) => mockGetShift(...args),
  createShift: (...args: unknown[]) => mockCreateShift(...args),
  updateShift: (...args: unknown[]) => mockUpdateShift(...args),
  deleteShift: (...args: unknown[]) => mockDeleteShift(...args),
  getShiftTemplates: () => mockGetShiftTemplates(),
}));

jest.mock('../../services/skillService', () => ({
  __esModule: true,
  getSkills: () => Promise.resolve({ success: true, data: [{ id: 1, name: 'ICU' }, { id: 2, name: 'Triage' }] }),
}));

jest.mock('../../services/scheduleService', () => ({
  __esModule: true,
  getSchedules: (...args: unknown[]) => mockGetSchedules(...args),
}));

jest.mock('../../services/departmentService', () => ({
  __esModule: true,
  getDepartments: (...args: unknown[]) => mockGetDepartments(...args),
}));

const Shifts = require('./Shifts').default;

const renderPage = (path = '/shifts') =>
  render(<MemoryRouter initialEntries={[path]}><Shifts /></MemoryRouter>);

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

/**
 * Opens the first shift card's ⋯ menu. Its items are mounted only while it
 * is open — the menu used to depend on Bootstrap's never-loaded JavaScript,
 * and these tests clicked items no user could reach (#840).
 */
const openShiftMenu = async () => {
  await userEvent.click((await screen.findAllByRole('button', { name: /shift actions/i }))[0]);
};

describe('<Shifts />', () => {
  beforeEach(() => {
    permissions = ['assignment.manage'];
    mockGetSchedules.mockResolvedValue(
      ok([
        {
          id: 1,
          name: 'S1',
          startDate: '2026-04-01',
          endDate: '2026-04-07',
          status: 'draft',
          departmentId: 10,
          departmentName: 'Emergency Medicine',
          createdAt: 'x',
          updatedAt: 'x',
        },
      ])
    );
    mockGetDepartments.mockResolvedValue(ok([{ id: 10, name: 'Emergency Medicine' }]));
    mockGetShifts.mockResolvedValue(
      ok([
        {
          id: 5,
          // No `name`: the API's Shift contract has none, so the card is
          // labelled "<department> <date>".
          date: '2026-04-02',
          startTime: '22:00',
          endTime: '06:00', // crosses midnight -> duration branch
          scheduleId: 1,
          departmentId: 10,
          minStaff: 2,
          maxStaff: 3,
          status: 'open',
          notes: 'note',
        },
      ])
    );
    mockGetShift.mockResolvedValue(ok({ id: 5, scheduleId: 1, date: '2026-04-02', startTime: '22:00', endTime: '06:00', requiredSkills: [] }));
    mockCreateShift.mockResolvedValue(ok({ id: 99 }));
    mockUpdateShift.mockResolvedValue(ok({ id: 5 }));
    mockDeleteShift.mockResolvedValue(ok(undefined));
    mockGetShiftTemplates.mockResolvedValue(ok([]));
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('supports search/filter, add modal validation, create, edit, and delete', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: /shift management/i })).toBeInTheDocument();

    // Search term filters the table. The term must match a field the API
    // actually sends (here `notes`); the search box is debounced by 300ms, so
    // assert *after* the debounce rather than racing it.
    await userEvent.type(screen.getByPlaceholderText(/search shifts/i), 'note');
    expect(await screen.findByText(/Emergency Medicine 2026-04-02/i)).toBeInTheDocument();

    // Open add modal and trigger validation error
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /add new shift/i })).not.toBeDisabled()
    );
    await userEvent.click(screen.getByRole('button', { name: /add new shift/i }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    // jsdom 20+ enforces HTML5 constraint validation; submit the form directly
    // to bypass it and let the React handler run its own validation check.
    const dialog = screen.getByRole('dialog');
    const modalForm = dialog.querySelector('form')!;
    fireEvent.submit(modalForm);
    expect(await screen.findByRole('alert')).toHaveTextContent(/please fill in schedule/i);

    // Fill minimal required fields and create
    await userEvent.selectOptions(within(dialog).getByLabelText(/^schedule \*/i), '1');
    await userEvent.clear(within(dialog).getByLabelText(/^date \*/i));
    await userEvent.type(within(dialog).getByLabelText(/^date \*/i), '2026-04-03');
    await userEvent.clear(within(dialog).getByLabelText(/^start time \*/i));
    await userEvent.type(within(dialog).getByLabelText(/^start time \*/i), '08:00');
    await userEvent.clear(within(dialog).getByLabelText(/^end time \*/i));
    await userEvent.type(within(dialog).getByLabelText(/^end time \*/i), '16:00');
    await userEvent.clear(within(dialog).getByLabelText(/^min staff \*/i));
    await userEvent.type(within(dialog).getByLabelText(/^min staff \*/i), '1');
    await userEvent.click(within(dialog).getByRole('button', { name: /create shift/i }));
    await waitFor(() => expect(mockCreateShift).toHaveBeenCalled());

    // Edit existing shift
    await userEvent.clear(screen.getByPlaceholderText(/search shifts/i));
    await userEvent.type(screen.getByPlaceholderText(/search shifts/i), 'note');
    await screen.findByText(/Emergency Medicine 2026-04-02/i);
    await openShiftMenu();
    await userEvent.click(screen.getAllByRole('menuitem', { name: /^edit$/i })[0]);
    await userEvent.clear(screen.getByLabelText(/notes/i));
    await userEvent.type(screen.getByLabelText(/notes/i), 'updated');
    await userEvent.click(screen.getByRole('button', { name: /update shift/i }));
    expect(mockUpdateShift).toHaveBeenCalled();

    // Delete existing shift — now uses ConfirmModal; click Delete then Confirm
    await openShiftMenu();
    await userEvent.click(screen.getAllByRole('menuitem', { name: /^delete$/i })[0]);
    const confirmBtn = await screen.findByRole('button', { name: /^confirm$/i });
    await userEvent.click(confirmBtn);
    expect(mockDeleteShift).toHaveBeenCalled();
  });

  it('does not delete when user cancels the confirm modal', async () => {
    renderPage();
    await screen.findByText(/Emergency Medicine 2026-04-02/i);
    // Click delete to open the ConfirmModal
    await openShiftMenu();
    await userEvent.click(screen.getAllByRole('menuitem', { name: /^delete$/i })[0]);
    // Click the Cancel button inside the modal instead of Confirm
    const cancelBtn = await screen.findByRole('button', { name: /^cancel$/i });
    await userEvent.click(cancelBtn);
    expect(mockDeleteShift).not.toHaveBeenCalled();
  });

  it('offers only to look at who worked a shift of an archived schedule', async () => {
    mockGetSchedules.mockResolvedValue(
      ok([{ id: 1, name: 'S1', startDate: '2026-04-01', endDate: '2026-04-07', status: 'archived' }])
    );
    renderPage();
    await openShiftMenu();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Staff']);
    expect(screen.getByRole('button', { name: /add new shift/i })).toBeDisabled();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Staff' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: 'Assign someone' })).not.toBeInTheDocument();
  });

  it('refreshes after an optimization abandoned elsewhere has finished', async () => {
    renderPage();
    await screen.findByText(/Emergency Medicine 2026-04-02/i);
    expect(mockFinishedOptimizationRefresh).toHaveBeenCalled();
  });

  // The API sends `HH:MM:SS`; the card used to show "07:00:00 - 15:00:00" and
  // "Duration: NaNh" for it (#891).
  it('shows API times without seconds and the real duration', async () => {
    mockGetShifts.mockResolvedValue(
      ok([
        {
          id: 6,
          date: '2026-04-02',
          startTime: '07:00:00',
          endTime: '15:00:00',
          scheduleId: 1,
          departmentId: 10,
          minStaff: 1,
          status: 'open',
        },
      ])
    );
    renderPage();

    expect(await screen.findByText('07:00 - 15:00')).toBeInTheDocument();
    expect(screen.getByText('8h')).toBeInTheDocument();
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });

  it('tells an understaffed shift from a staffed and a cancelled one', async () => {
    const shift = { date: '2026-04-02', startTime: '07:00', endTime: '15:00', scheduleId: 1, departmentId: 10, minStaff: 2, maxStaff: 3, status: 'open' };
    mockGetShifts.mockResolvedValue(
      ok([
        { ...shift, id: 6, assignedStaff: 1 },
        { ...shift, id: 7, assignedStaff: 2 },
        { ...shift, id: 8, assignedStaff: 0, status: 'cancelled' },
      ])
    );
    renderPage();

    expect(await screen.findByText('Need 1 more')).toBeInTheDocument();
    expect(screen.getByText('Staffed')).toBeInTheDocument();
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
    expect(screen.queryByText('open')).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: /shift actions/i })[2]);
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Delete']);
  });

  it('cancels a shift once it is confirmed, and says why it could not (#1289)', async () => {
    renderPage();
    const cancel = async () => {
      await userEvent.click((await screen.findAllByRole('button', { name: /shift actions/i }))[0]);
      await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel shift' }));
      return within(screen.getByRole('dialog'));
    };
    await userEvent.click((await cancel()).getByRole('button', { name: 'Keep shift' }));
    expect(mockUpdateShift).not.toHaveBeenCalled();

    mockUpdateShift.mockRejectedValueOnce(new ApiError('Somebody has already worked this shift', 409));
    await userEvent.click((await cancel()).getByRole('button', { name: 'Cancel shift' }));
    expect(await screen.findByText('Somebody has already worked this shift')).toBeInTheDocument();

    mockUpdateShift.mockRejectedValueOnce(new Error('offline'));
    await userEvent.click((await cancel()).getByRole('button', { name: 'Cancel shift' }));
    expect(await screen.findByText('Failed to cancel shift.')).toBeInTheDocument();

    await userEvent.click((await cancel()).getByRole('button', { name: 'Cancel shift' }));
    expect(await screen.findByText('Shift cancelled.')).toBeInTheDocument();
    expect(mockUpdateShift).toHaveBeenLastCalledWith(expect.anything(), { status: 'cancelled' });
  });

  it('keeps the shift actions closed until the ⋯ button opens them, and closes after a choice', async () => {
    renderPage();
    const toggle = (await screen.findAllByRole('button', { name: /shift actions/i }))[0];
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menuitem', { name: /^edit$/i })).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it("opens the edit form on the shift's own values, also after another shift", async () => {
    const shift = { date: '2026-04-02', startTime: '07:00', endTime: '15:00', scheduleId: 1, departmentId: 10, minStaff: 1, status: 'open' };
    mockGetShifts.mockResolvedValue(
      ok([{ ...shift, id: 5 }, { ...shift, id: 6, date: '2026-04-05', startTime: '22:00', endTime: '06:00' }])
    );
    renderPage();

    const expectForm = async (index: number, date: string, start: string, end: string) => {
      await userEvent.click((await screen.findAllByRole('button', { name: /shift actions/i }))[index]);
      await userEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByLabelText(/^department \*/i)).toHaveValue('Emergency Medicine');
      expect(dialog.getByLabelText(/^date \*/i)).toHaveValue(date);
      expect(dialog.getByLabelText(/^start time \*/i)).toHaveValue(start);
      expect(dialog.getByLabelText(/^end time \*/i)).toHaveValue(end);
      await userEvent.click(dialog.getByRole('button', { name: /^cancel$/i }));
    };
    await expectForm(0, '2026-04-02', '07:00', '15:00');
    await expectForm(1, '2026-04-05', '22:00', '06:00');
  });

  it('shows schedule and department read-only when editing, and sends only what the update saves', async () => {
    renderPage();
    await openShiftMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    expect(screen.getByLabelText(/^schedule \*/i)).toBeDisabled();
    expect(screen.getByLabelText(/^department \*/i)).toBeDisabled();

    await userEvent.clear(screen.getByLabelText(/notes/i));
    await userEvent.click(screen.getByRole('button', { name: /update shift/i }));

    await waitFor(() => expect(mockUpdateShift).toHaveBeenCalled());
    const [id, sent] = mockUpdateShift.mock.calls[0];
    expect(id).toBe(5);
    expect(sent).toEqual({
      date: '2026-04-02',
      startTime: '22:00',
      endTime: '06:00',
      breakMinutes: 0,
      minStaff: 2,
      maxStaff: 3,
      notes: null,
    });
    expect(updateShiftBody.parse(sent)).toEqual(sent);
  });

  it("shows the shift's required skills and saves the changed list", async () => {
    mockGetShift.mockResolvedValue(
      ok({ id: 5, requiredSkills: [{ skillId: 1, skillName: 'ICU', minProficiency: 2, minQualifiedLevel: null, minQualifiedStaff: null }] })
    );
    renderPage();
    await openShiftMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));

    const icu = within(await screen.findByRole('group', { name: 'ICU' }));
    expect(icu.getByLabelText(/^everyone/i)).toHaveValue('2');
    await userEvent.selectOptions(icu.getByLabelText(/^some people/i), '4');
    await userEvent.clear(icu.getByLabelText(/^how many/i));
    await userEvent.type(icu.getByLabelText(/^how many/i), '3');
    await screen.findByRole('option', { name: 'Triage' });
    await userEvent.selectOptions(screen.getByLabelText('Add a required skill'), 'Triage');
    await userEvent.click(screen.getByRole('button', { name: /update shift/i }));

    await waitFor(() => expect(mockUpdateShift).toHaveBeenCalled());
    expect(updateShiftBody.parse(mockUpdateShift.mock.calls[0][1]).requiredSkills).toEqual([
      { skillId: 1, minProficiency: 2, minQualifiedLevel: 4, minQualifiedStaff: 3 },
      { skillId: 2 },
    ]);
  });

  it('fills a new shift from a template of its department, and every value can still be changed (#754)', async () => {
    const template = { startTime: '07:00:00', endTime: '15:00:00', breakMinutes: 30, minStaff: 2, maxStaff: 4, requiredSkills: [{ skillId: 1, skillName: 'ICU', minProficiency: 2 }] };
    mockGetShiftTemplates.mockResolvedValue(
      ok([{ ...template, id: 3, name: 'Morning', departmentId: 10 }, { ...template, id: 4, name: 'Elsewhere', departmentId: 20 }])
    );
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: /add new shift/i })).not.toBeDisabled());
    await userEvent.click(screen.getByRole('button', { name: /add new shift/i }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByLabelText('Template')).toBeDisabled();

    await userEvent.selectOptions(dialog.getByLabelText(/^schedule \*/i), '1');
    await dialog.findByRole('option', { name: 'Morning' });
    expect(dialog.queryByRole('option', { name: 'Elsewhere' })).not.toBeInTheDocument();
    await userEvent.selectOptions(dialog.getByLabelText('Template'), 'Morning');
    expect(dialog.getByLabelText(/^start time \*/i)).toHaveValue('07:00');
    expect(dialog.getByLabelText(/^min staff \*/i)).toHaveValue(2);
    expect(dialog.getByRole('group', { name: 'ICU' })).toBeInTheDocument();

    fireEvent.change(dialog.getByLabelText(/^date \*/i), { target: { value: '2026-04-03' } });
    fireEvent.change(dialog.getByLabelText(/^max staff/i), { target: { value: '3' } });
    await userEvent.click(dialog.getByRole('button', { name: /create shift/i }));

    await waitFor(() => expect(mockCreateShift).toHaveBeenCalled());
    expect(createShiftBody.parse(mockCreateShift.mock.calls[0][0])).toEqual({
      scheduleId: 1,
      departmentId: 10,
      templateId: 3,
      date: '2026-04-03',
      startTime: '07:00',
      endTime: '15:00',
      breakMinutes: 30,
      minStaff: 2,
      maxStaff: 3,
      requiredSkills: [{ skillId: 1, minProficiency: 2 }],
    });
  });

  it('offers only the days and the department of the chosen schedule, and no archived one (#1209)', async () => {
    const other = { id: 2, name: 'S2', startDate: '2031-05-01', endDate: '2031-05-31', status: 'draft', departmentId: 20, departmentName: 'Surgery' };
    mockGetSchedules.mockResolvedValue(ok([other, { ...other, id: 3, name: 'Old', status: 'archived' }]));
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: /add new shift/i })).not.toBeDisabled());
    await userEvent.click(screen.getByRole('button', { name: /add new shift/i }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByRole('option', { name: 'Old' })).not.toBeInTheDocument();

    await userEvent.selectOptions(dialog.getByLabelText(/^schedule \*/i), '2');
    expect(dialog.getByLabelText(/^department \*/i)).toHaveValue('Surgery');
    const date = dialog.getByLabelText(/^date \*/i);
    expect(date).toHaveValue('2031-05-01');
    expect(date).toHaveAttribute('min', '2031-05-01');
    expect(date).toHaveAttribute('max', '2031-05-31');

    fireEvent.change(dialog.getByLabelText(/^start time \*/i), { target: { value: '08:00' } });
    fireEvent.change(dialog.getByLabelText(/^end time \*/i), { target: { value: '16:00' } });
    await userEvent.click(dialog.getByRole('button', { name: /create shift/i }));
    await waitFor(() => expect(mockCreateShift).toHaveBeenCalled());
    expect(createShiftBody.parse(mockCreateShift.mock.calls[0][0])).toMatchObject({ scheduleId: 2, departmentId: 20, date: '2031-05-01' });
  });

  it('names the template a shift came from', async () => {
    mockGetShifts.mockResolvedValue(
      ok([{ id: 5, date: '2026-04-02', startTime: '07:00', endTime: '15:00', scheduleId: 1, departmentId: 10, minStaff: 1, status: 'open', templateId: 3, templateName: 'Morning' }])
    );
    renderPage();
    expect(await screen.findByText('Morning')).toBeInTheDocument();
  });

  it('offers no skill editor when the stored skills cannot be read', async () => {
    mockGetShift.mockRejectedValue(new Error('down'));
    renderPage();
    await openShiftMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('down');
    expect(screen.queryByRole('group', { name: 'Required skills' })).not.toBeInTheDocument();
  });

  /**
   * Staffing a shift is `assignment.manage`; editing the shift itself is not.
   * The menu entry is omitted without it rather than shown and refused — the
   * same rule the rest of the app follows, and the reason `onManageStaff` is
   * an optional prop on the table.
   */
  it('offers the staffing action only with assignment.manage', async () => {
    renderPage();
    await openShiftMenu();
    expect(screen.getByRole('menuitem', { name: /Staff/ })).toBeInTheDocument();
  });

  it('omits the staffing action without assignment.manage', async () => {
    permissions = [];
    renderPage();
    await openShiftMenu();
    expect(screen.queryByRole('menuitem', { name: /Staff/ })).not.toBeInTheDocument();
    // Editing and deleting are unaffected: they are a different authority and
    // this change must not have narrowed them.
    expect(screen.getByRole('menuitem', { name: /Edit/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Delete/ })).toBeInTheDocument();
  });

  it('opens the staffing panel for the chosen shift', async () => {
    renderPage();
    await openShiftMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /Staff/ }));

    const dialog = await screen.findByRole('dialog');
    // The heading names the shift, so a modal opened from a long list is not
    // ambiguous about which one it is editing.
    expect(within(dialog).getByText(/2026-04-02/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks for four weeks from today, and for the dates the person chooses (#1208)', async () => {
    renderPage();
    await screen.findByText(/Emergency Medicine 2026-04-02/i);
    expect(mockGetShifts).toHaveBeenLastCalledWith({ startDate: todayIso(), endDate: todayIso(27) });

    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-04-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-04-30' } });
    await waitFor(() => expect(mockGetShifts).toHaveBeenLastCalledWith({ startDate: '2026-04-01', endDate: '2026-04-30' }));
    const link = await screen.findByRole('link', { name: /export csv/i });
    expect(link).toHaveAttribute('href', expect.stringContaining('startDate=2026-04-01&endDate=2026-04-30'));
  });

  it('asks for a department first when there are many, and reads the shifts of that one (#1351)', async () => {
    mockGetDepartments.mockResolvedValue(ok(Array.from({ length: 21 }, (_, i) => ({ id: i + 1, name: `Ward ${i + 1}` }))));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Choose a department' })).toBeInTheDocument();
    expect(mockGetShifts).not.toHaveBeenCalled();
    expect(mockGetSchedules).not.toHaveBeenCalled();

    await userEvent.selectOptions(screen.getByLabelText('Filter by department'), 'Ward 10');
    expect(await screen.findByRole('button', { name: /shift actions/i })).toBeInTheDocument();
    expect(mockGetShifts).toHaveBeenCalledWith({ startDate: todayIso(), endDate: todayIso(27), departmentId: 10 });
    expect(mockGetSchedules).toHaveBeenCalledWith({ startDate: todayIso(), departmentId: 10 });
  });

  it.each([
    ['shifts', mockGetShifts],
    ['schedules', mockGetSchedules],
    ['departments', mockGetDepartments],
  ])('says so when the %s are refused, and reads them again on request', async (_list, mock) => {
    mock.mockRejectedValueOnce(new Error('Refused'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Refused');
    await userEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText(/Emergency Medicine 2026-04-02/i)).toBeInTheDocument();
  });

  it('says so when the shift a link names cannot be read', async () => {
    mockGetShift.mockRejectedValue(new Error('Shift not found'));
    renderPage('/shifts?staff=9');
    expect(await screen.findByRole('alert')).toHaveTextContent('Shift not found');
  });

  it('opens the staffing panel a notice links to', async () => {
    // The list of the page does not hold it.
    mockGetShifts.mockResolvedValue(ok([]));
    renderPage('/shifts?staff=5');
    expect(await screen.findByRole('dialog')).toHaveTextContent('2026-04-02');
  });

  it('ignores such a link without assignment.manage', async () => {
    permissions = [];
    renderPage('/shifts?staff=5');
    await openShiftMenu();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
