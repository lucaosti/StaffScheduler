import { cleanup, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { createShiftsFromTemplateBody } from '@staff-scheduler/shared';
import { ApiError } from '../../services/apiUtils';
import { toLocalDateString } from '../../utils/format';
import type { ScheduleFilters } from '../../services/scheduleService';
import type { ScheduleWithShifts } from '../../types';

const mockGetSchedules = jest.fn();
const mockGetScheduleWithShifts = jest.fn();
const mockCreateSchedule = jest.fn();
const mockUpdateSchedule = jest.fn();
const mockDuplicateSchedule = jest.fn();
const mockDeleteSchedule = jest.fn();
const mockGenerateSchedule = jest.fn();
const mockPublish = jest.fn();
const mockArchive = jest.fn();
const mockGetSoftRuleBreaches = jest.fn();
const mockGetAssignments = jest.fn();
const mockGetPredecessors = jest.fn();

const mockGetEmployees = jest.fn();
const mockGetShifts = jest.fn();
const mockImportShifts = jest.fn();
const mockGetDepartments = jest.fn();
const mockGetShiftTemplates = jest.fn();
const mockCreateShiftsFromTemplate = jest.fn();

jest.mock('../../services/scheduleService', () => ({
  __esModule: true,
  getSchedules: (...args: unknown[]) => mockGetSchedules(...args),
  getScheduleWithShifts: (...args: unknown[]) => mockGetScheduleWithShifts(...args),
  createSchedule: (...args: unknown[]) => mockCreateSchedule(...args),
  updateSchedule: (...args: unknown[]) => mockUpdateSchedule(...args),
  getPredecessorCandidates: (...args: unknown[]) => mockGetPredecessors(...args),
  duplicateSchedule: (...args: unknown[]) => mockDuplicateSchedule(...args),
  deleteSchedule: (...args: unknown[]) => mockDeleteSchedule(...args),
  generateSchedule: (...args: unknown[]) => mockGenerateSchedule(...args),
  publishSchedule: (...args: unknown[]) => mockPublish(...args),
  archiveSchedule: (...args: unknown[]) => mockArchive(...args),
  getSoftRuleBreaches: (...args: unknown[]) => mockGetSoftRuleBreaches(...args),
}));

jest.mock('../../services/employeeService', () => ({
  __esModule: true,
  getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
}));

jest.mock('../../services/shiftService', () => ({
  __esModule: true,
  getShifts: (...args: unknown[]) => mockGetShifts(...args),
  getShiftTemplates: (...args: unknown[]) => mockGetShiftTemplates(...args),
  createShiftsFromTemplate: (...args: unknown[]) => mockCreateShiftsFromTemplate(...args),
  importShifts: (...args: unknown[]) => mockImportShifts(...args),
}));

jest.mock('../../services/assignmentService', () => ({
  ...jest.requireActual('../../services/assignmentService'),
  getAssignments: (...args: unknown[]) => mockGetAssignments(...args),
}));

jest.mock('../../services/departmentService', () => ({
  __esModule: true,
  getDepartments: (...args: unknown[]) => mockGetDepartments(...args),
}));

const mockListHolidays = jest.fn();
jest.mock('../../services/orgService', () => ({
  __esModule: true,
  listHolidays: (...args: unknown[]) => mockListHolidays(...args),
}));

let mockPermissions: string[];
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, permissions: mockPermissions } }),
}));

const ALL_CODES = ['schedule.read', 'shift.manage', 'schedule.manage', 'schedule.optimize', 'schedule.publish', 'assignment.manage'];

const SchedulePage = require('./Schedule').default;
const Schedule = () => <MemoryRouter><SchedulePage /></MemoryRouter>;

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

/**
 * The with-shifts response, one person on shift 100. Typed, so a fixture the
 * API would never send does not compile (#998). User 999 is not in the
 * employee list: the name has to come from the response itself.
 */
const scheduleWithAssignment = (id: number, shiftDate: string): ScheduleWithShifts => ({
  id,
  name: 'Week 1',
  startDate: '2020-01-01',
  endDate: '2099-12-31',
  status: 'draft',
  shifts: [
    {
      id: 100,
      scheduleId: id,
      departmentId: 10,
      date: shiftDate,
      startTime: '08:00:00',
      endTime: '16:00:00',
      breakMinutes: 0,
      minStaff: 2,
      maxStaff: 3,
      assignedStaff: 1,
      status: 'open',
      assignments: [
        { id: 500, shiftId: 100, userId: 999, userName: 'Grace Hopper', shiftDate, status: 'pending' },
      ],
    },
  ],
});

/** One shift without people, on the Thursday of the week that the clock shows. */
const showEmptyShift = (status: 'open' | 'cancelled' = 'open') => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-08-05T12:00:00.000Z')); // Wednesday, midday UTC
  const schedule = scheduleWithAssignment(1, '2026-08-06');
  mockGetScheduleWithShifts.mockResolvedValue(
    ok({ ...schedule, shifts: [{ ...schedule.shifts[0], status, assignedStaff: 0, assignments: [] }] })
  );
};

const openStaffingFromTheGrid = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Assign Staff' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('heading')).toHaveTextContent('2026-08-06 08:00–16:00');
  expect(await dialog.findByRole('button', { name: 'Assign someone' })).toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
};

/** In the week and in the month: named as cancelled, short of nobody, open to nobody and not counted (#1289). */
const expectCancelledIsNoWork = async () => {
  showEmptyShift('cancelled');
  mockGetShifts.mockResolvedValue(ok([{ ...monthShiftFixture, date: '2026-08-06', status: 'cancelled' }]));
  render(<Schedule />);
  expect(await screen.findByText('Cancelled')).toBeInTheDocument();
  expect(screen.queryByText(/need 2 more/i)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Assign Staff' })).not.toBeInTheDocument();
  expect(screen.getByText(/^0 shifts/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /month/i }));
  expect(await screen.findByText(/Cancelled$/)).toBeInTheDocument();
  expect(screen.getByText(/^0 shifts/)).toBeInTheDocument();
};

/** The single shift every month-grid assertion is written against. */
let monthShiftFixture: Record<string, unknown>;

describe('<Schedule />', () => {
  afterEach(() => {
    // A no-op when a test never installed fake timers, so this is safe to run
    // unconditionally rather than duplicated per test that needs it.
    jest.useRealTimers();
  });

  beforeEach(() => {
    mockPermissions = ALL_CODES;
    const today = new Date();
    // The LOCAL calendar day, which is what the page keys its cells on. The
    // UTC day (`toISOString()`) differs from it for the offset's worth of
    // hours every day, and for those hours this suite failed on a fixture the
    // page correctly refused to place in today's cell.
    const todayIso = toLocalDateString(today);
    mockGetDepartments.mockResolvedValue(ok([{ id: 10, name: 'Emergency Medicine' }]));
    mockGetEmployees.mockResolvedValue(
      ok([
        {
          id: 1,
          employeeId: 'E-001',
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
          isActive: true,
          createdAt: 'x',
          updatedAt: 'x',
        },
      ])
    );
    monthShiftFixture = {
      id: 100,
      name: 'Day',
      date: todayIso,
      startTime: '08:00',
      endTime: '16:00',
      departmentId: 10,
      minStaff: 2,
      status: 'open',
    };
    mockGetShifts.mockResolvedValue(ok([monthShiftFixture]));

    // Wide enough to cover whatever week a test shows: the page loads only
    // the shifts of schedules overlapping the visible week (#844).
    mockGetSchedules.mockResolvedValue(
      ok([
        {
          id: 1,
          name: 'Week 1',
          startDate: '2020-01-01',
          endDate: '2099-12-31',
          status: 'draft',
          createdAt: 'x',
          updatedAt: 'x',
        },
      ])
    );

    mockGetScheduleWithShifts.mockResolvedValue(ok(scheduleWithAssignment(1, todayIso)));

    mockCreateSchedule.mockResolvedValue(ok({ id: 2 }));
    mockUpdateSchedule.mockResolvedValue(ok({ id: 1 }));
    mockDuplicateSchedule.mockResolvedValue(ok({ id: 2 }));
    mockDeleteSchedule.mockResolvedValue(ok({ message: 'done' }));
    mockGenerateSchedule.mockResolvedValue(ok({ message: 'done' }));
    mockPublish.mockResolvedValue(ok({ id: 1 }));
    mockArchive.mockResolvedValue(ok({ id: 1 }));
    mockGetSoftRuleBreaches.mockResolvedValue(ok([]));
    mockGetAssignments.mockReset().mockResolvedValue(ok([]));
  });

  it.each([
    ['New Schedule', 'schedule.manage'],
    ['Archive', 'schedule.manage'],
    ['Edit', 'schedule.manage'],
    ['Duplicate', 'schedule.manage'],
    ['Delete', 'schedule.manage'],
    ['Generate', 'schedule.optimize'],
    ['Publish', 'schedule.publish'],
    ['Import shifts', 'shift.manage'],
  ])('offers "%s" only to holders of %s', async (button, code) => {
    mockPermissions = ALL_CODES.filter((c) => c !== code);
    render(<Schedule />);
    await screen.findByText('Week 1');
    expect(screen.queryByRole('button', { name: button })).not.toBeInTheDocument();
    cleanup();

    mockPermissions = ['schedule.read', code];
    render(<Schedule />);
    expect((await screen.findAllByRole('button', { name: button })).length).toBeGreaterThan(0);
  });

  it('invites only those who may assign people to staff an empty cell', async () => {
    showEmptyShift();

    mockPermissions = ['schedule.read'];
    render(<Schedule />);
    await screen.findByText('2026-08-06');
    expect(screen.queryByText('Assign Staff')).not.toBeInTheDocument();
    cleanup();

    mockPermissions = ['schedule.read', 'assignment.manage'];
    render(<Schedule />);
    await openStaffingFromTheGrid();
  });

  describe('in a large organization (#1351)', () => {
    const departments = Array.from({ length: 21 }, (_, i) => ({ id: i + 1, name: `Ward ${i + 1}` }));

    beforeEach(() => {
      for (const mock of [mockGetSchedules, mockGetScheduleWithShifts, mockGetShifts]) mock.mockClear();
    });

    it('asks for a department before it reads any shift, and then reads only that one', async () => {
      mockGetDepartments.mockResolvedValue(ok(departments));
      render(<Schedule />);
      expect(await screen.findByText('Week 1')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Choose a department' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /month/i }));
      expect(mockGetScheduleWithShifts).not.toHaveBeenCalled();
      expect(mockGetShifts).not.toHaveBeenCalled();

      // A card can still be generated: its schedule is offered on its own.
      await userEvent.click(screen.getAllByRole('button', { name: 'Generate' })[1]);
      expect(within(screen.getByRole('dialog')).getByRole('combobox')).toHaveDisplayValue(/^Week 1/);
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

      await userEvent.click(screen.getByRole('button', { name: /week view/i }));
      await userEvent.selectOptions(screen.getByLabelText('Filter by department'), 'Ward 7');
      expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Choose a department' })).not.toBeInTheDocument();
      expect(mockGetSchedules).toHaveBeenCalledWith(expect.objectContaining({ departmentId: 7, startDate: expect.any(String) }));
    });

    it('reads the schedules one page at a time, and counts the people without listing them', async () => {
      const [schedule] = (await mockGetSchedules()).data;
      mockGetSchedules.mockImplementation(({ page }: ScheduleFilters) =>
        Promise.resolve({ success: true, data: [{ ...schedule, name: page === 2 ? 'Oldest' : 'Newest' }], meta: { total: 51 } })
      );
      mockGetEmployees.mockResolvedValue({ success: true, data: [], meta: { total: 8000 } });
      render(<Schedule />);
      expect(await screen.findByText('Newest')).toBeInTheDocument();
      expect(await screen.findByText(/8000 employees/)).toBeInTheDocument();
      expect(mockGetEmployees).toHaveBeenLastCalledWith({ page: 1, pageSize: 1 });

      await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(await screen.findByText('Oldest')).toBeInTheDocument();
      expect(mockGetSchedules).toHaveBeenLastCalledWith({ page: 2, pageSize: 50 });
    });
  });

  it.each([
    ['departments', mockGetDepartments],
    ['schedules', mockGetSchedules],
    ['people', mockGetEmployees],
  ])('says so when the %s are refused, instead of showing none', async (_list, mock) => {
    mock.mockRejectedValue(new Error('Refused'));
    render(<Schedule />);
    expect((await screen.findAllByText('Refused')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/no schedules/i)).not.toBeInTheDocument();
  });

  it('says so when the month is refused', async () => {
    mockGetShifts.mockRejectedValue(new Error('Refused'));
    render(<Schedule />);
    await userEvent.click(await screen.findByRole('button', { name: /month/i }));
    expect(await screen.findByText('Refused')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('covers create modal validation + success path', async () => {
    render(<Schedule />);
    expect(await screen.findByRole('heading', { name: /schedule management/i })).toBeInTheDocument();

    // Open create modal
    await userEvent.click(screen.getByTestId('open-create-schedule'));
    expect(screen.getByRole('heading', { name: /create schedule/i })).toBeInTheDocument();

    // Submit empty -> the shared Zod schema (via zodResolver) blocks the submit
    // and surfaces inline field errors; no request is made.
    const modalForm = screen.getByRole('button', { name: /create schedule/i }).closest('form')!;
    fireEvent.submit(modalForm);
    expect(await screen.findByText(/name is required/i)).toBeInTheDocument();
    expect(mockCreateSchedule).not.toHaveBeenCalled();

    // Fill dates invalid -> end before start (schema's dateOrder refine, attached
    // to the endDate field).
    await userEvent.type(screen.getByLabelText(/name \*/i), 'My Schedule');
    await userEvent.type(screen.getByLabelText(/start date \*/i), '2026-04-10');
    await userEvent.type(screen.getByLabelText(/end date \*/i), '2026-04-01');
    await userEvent.selectOptions(screen.getByLabelText(/department \*/i), '10');
    await userEvent.click(screen.getByRole('button', { name: /create schedule/i }));
    expect(await screen.findByText(/endDate must not be before startDate/i)).toBeInTheDocument();
    expect(mockCreateSchedule).not.toHaveBeenCalled();

    // Fix end date -> success
    await userEvent.clear(screen.getByLabelText(/end date \*/i));
    await userEvent.type(screen.getByLabelText(/end date \*/i), '2026-04-11');
    await userEvent.click(screen.getByRole('button', { name: /create schedule/i }));
    await waitFor(() => expect(mockCreateSchedule).toHaveBeenCalled());
  });

  it('imports shifts from a file whose template names the chosen schedule and department', async () => {
    mockGetSchedules.mockResolvedValue(
      ok([
        { id: 7, name: 'May', status: 'draft', startDate: '2026-05-01', endDate: '2026-05-31', departmentId: 10 },
        { id: 8, name: 'June', status: 'draft', startDate: '2026-06-01', endDate: '2026-06-30', departmentId: 11 },
      ])
    );
    mockImportShifts.mockResolvedValue(ok({ inserted: 3, errors: [] }));
    render(<Schedule />);
    await userEvent.click(await screen.findByRole('button', { name: 'Import shifts' }));

    const dialog = screen.getByRole('dialog', { name: 'Import shifts' });
    const template = within(dialog).getByRole('link', { name: 'Download a template' });
    const row = (ids: string, day: string) => encodeURIComponent(`\r\n${ids},${day},09:00,17:00,1,2\r\n`);
    expect(template.getAttribute('href')).toContain(row('7,10', '2026-05-01'));
    await userEvent.selectOptions(within(dialog).getByLabelText('Schedule for the template'), '8');
    expect(template.getAttribute('href')).toContain(row('8,11', '2026-06-01'));

    await userEvent.upload(
      within(dialog).getByLabelText('CSV file'),
      new File(['the shifts'], 'shifts.csv', { type: 'text/csv' })
    );
    const submit = within(dialog).getByRole('button', { name: 'Import' });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);
    expect(mockImportShifts).toHaveBeenCalledWith('the shifts');
    expect(await screen.findByText('Rows imported: 3')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  describe('correcting a schedule', () => {
    beforeEach(() => {
      mockGetSchedules.mockResolvedValue(
        ok([{ id: 7, name: 'May', status: 'draft', startDate: '2026-05-01', endDate: '2026-05-31', departmentId: 10, notes: 'Short', previousScheduleId: 5 }])
      );
      mockGetPredecessors.mockReset().mockResolvedValue(
        ok([
          { id: 6, name: 'April, second try', startDate: '2026-04-01', endDate: '2026-04-30', status: 'published', isDefault: true },
          { id: 5, name: 'April', startDate: '2026-04-01', endDate: '2026-04-30', status: 'archived', isDefault: false },
        ])
      );
      render(<Schedule />);
    });

    it('edits it in the create form, filled with its values', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      expect(screen.getByLabelText('Start Date *')).toHaveValue('2026-05-01');
      expect(screen.queryByLabelText('Department *')).not.toBeInTheDocument();

      await userEvent.type(screen.getByLabelText('Name *'), ' 2026');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByText('Schedule "May 2026" saved.')).toBeInTheDocument();
      expect(mockUpdateSchedule).toHaveBeenCalledWith(7, {
        name: 'May 2026', startDate: '2026-05-01', endDate: '2026-05-31', notes: 'Short', previousScheduleId: 5,
      });
    });

    it('shows the previous schedule chosen before, and takes another or none', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      const previous = await screen.findByLabelText('Previous schedule');
      expect(previous).toHaveValue('5');
      expect(mockGetPredecessors).toHaveBeenCalledWith(7);

      await userEvent.selectOptions(previous, 'Automatic: April, second try');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(mockUpdateSchedule).toHaveBeenCalledWith(7, expect.objectContaining({ previousScheduleId: null }))
      );
    });

    it('does not offer one while copying, when the new period is not known', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Duplicate' }));
      expect(screen.queryByLabelText('Previous schedule')).not.toBeInTheDocument();
      expect(mockGetPredecessors).not.toHaveBeenCalled();
    });

    it('keeps the form open with the reason when the server refuses', async () => {
      mockUpdateSchedule.mockResolvedValue({ success: false, error: { code: 'CONFLICT', message: 'Period taken' } });
      await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await within(screen.getByRole('dialog')).findByText('Period taken')).toBeInTheDocument();
    });

    it('copies it to a period the planner chooses, and says which shifts were left out', async () => {
      mockDuplicateSchedule.mockResolvedValue(ok({ id: 2, skippedShifts: 3 }));
      await userEvent.click(await screen.findByRole('button', { name: 'Duplicate' }));
      expect(screen.getByLabelText('Start Date *')).toHaveValue('');

      await userEvent.type(screen.getByLabelText('Start Date *'), '2026-06-01');
      await userEvent.type(screen.getByLabelText('End Date *'), '2026-06-30');
      await userEvent.click(screen.getByRole('button', { name: 'Duplicate Schedule' }));

      await waitFor(() =>
        expect(mockDuplicateSchedule).toHaveBeenCalledWith(7, {
          name: 'May', startDate: '2026-06-01', endDate: '2026-06-30',
        })
      );
      expect(await screen.findByText(/Shifts not copied because their day is outside the new period: 3\./)).toBeInTheDocument();
    });

    it('deletes it only once confirmed', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
      expect(mockDeleteSchedule).not.toHaveBeenCalled();
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
      expect(await screen.findByText('Schedule deleted.')).toBeInTheDocument();
      expect(mockDeleteSchedule).toHaveBeenCalledWith(7);
    });
  });

  it('renders assignments and covers view toggles + generate modal guard', async () => {
    render(<Schedule />);
    await screen.findByRole('heading', { name: /schedule management/i });

    // The cell names the person and shows "Need more" for minStaff 2 with only 1 assignment
    expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
    expect(screen.getByText(/Need 1 more/i)).toBeInTheDocument();

    // Toggle month view (branch)
    await userEvent.click(screen.getByRole('button', { name: /month/i }));
    expect(await screen.findByRole('table', { name: /monthly shift calendar/i })).toBeInTheDocument();

    // Generate modal is enabled when schedules exist; submit with selected schedule -> ok
    await userEvent.click(screen.getAllByRole('button', { name: /^generate$/i })[0]);
    expect(screen.getByText(/Generate Schedule/i)).toBeInTheDocument();
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /^generate$/i }));
    expect(mockGenerateSchedule).toHaveBeenCalled();
  });

  /**
   * #559: the week view's assignment lookup used to key on
   * `date.toISOString()` (the UTC calendar day of a Date object that still
   * carries a real time-of-day) while the column header showed the same
   * Date's LOCAL calendar day — a real Date at 00:30 in Rome landing an
   * assignment on the wrong column near local midnight. The fix routes both
   * through the same local-day helper, `toLocalDateString`, already covered
   * for the UTC/local disagreement case directly in format.test.ts. This
   * test instead pins the general per-day wiring the bug was symptomatic
   * of — an assignment for a day other than "today" must land under its OWN
   * column, not merely render somewhere in the week — at a fixed midday UTC
   * instant so it is deterministic in every timezone CI might run in.
   */
  it('shows an assignment under its own day-of-week column, not merely somewhere in the week', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-05T12:00:00.000Z')); // Wednesday, midday UTC

    mockGetScheduleWithShifts.mockResolvedValue(ok(scheduleWithAssignment(1, '2026-08-06'))); // Thursday

    render(<Schedule />);
    await screen.findByRole('heading', { name: /schedule management/i });

    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row');
    const headerCells = within(rows[0]).getAllByRole('columnheader');
    const thursdayIndex = headerCells.findIndex((th) => /thu/i.test(th.textContent ?? ''));
    const sundayIndex = headerCells.findIndex((th) => /sun/i.test(th.textContent ?? ''));
    expect(thursdayIndex).toBeGreaterThan(0);
    expect(sundayIndex).toBeGreaterThan(0);

    const shiftRow = rows[1];
    const cells = within(shiftRow).getAllByRole('cell');
    expect(within(cells[thursdayIndex]).getByText('Grace Hopper')).toBeInTheDocument();
    expect(within(cells[sundayIndex]).queryByText('Grace Hopper')).not.toBeInTheDocument();
  });

  describe('filling a schedule from a template (#753)', () => {
    beforeEach(() => {
      mockGetSchedules.mockResolvedValue(
        ok([{ id: 1, name: 'May', startDate: '2026-05-04', endDate: '2026-05-17', status: 'draft', departmentId: 10 }])
      );
      mockGetShiftTemplates.mockResolvedValue(
        ok([
          { id: 3, name: 'Morning', departmentId: 10, startTime: '07:00:00', endTime: '15:00:00' },
          { id: 4, name: 'Elsewhere', departmentId: 20, startTime: '07:00:00', endTime: '15:00:00' },
        ])
      );
      mockCreateShiftsFromTemplate.mockReset();
    });

    const openModal = async () => {
      render(<Schedule />);
      await userEvent.click(await screen.findByRole('button', { name: /from template/i }));
      const modal = within(screen.getByRole('dialog', { name: /fill "may"/i }));
      await modal.findByRole('option', { name: 'Morning (07:00 - 15:00)' });
      return modal;
    };

    it('sends the chosen days within the period and reports what was created and skipped', async () => {
      mockCreateShiftsFromTemplate.mockResolvedValue(ok({ shiftIds: [1, 2, 3], skippedDates: ['2026-05-06'] }));
      const modal = await openModal();
      expect(modal.queryByRole('option', { name: /elsewhere/i })).not.toBeInTheDocument();
      // Two weeks of the preselected Monday to Friday, then one without Fridays.
      expect(modal.getByText(/shifts to create: 10\./i)).toBeInTheDocument();
      fireEvent.change(modal.getByLabelText(/end date/i), { target: { value: '2026-05-10' } });
      await userEvent.click(modal.getByLabelText('Fri'));
      expect(modal.getByText(/shifts to create: 4\./i)).toBeInTheDocument();

      await userEvent.selectOptions(modal.getByLabelText(/template/i), '3');
      await userEvent.click(modal.getByRole('button', { name: /create shifts/i }));

      expect(await screen.findByText(/shifts created: 3\. .*: 1\./i)).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const [scheduleId, body] = mockCreateShiftsFromTemplate.mock.calls[0];
      expect(scheduleId).toBe(1);
      expect(createShiftsFromTemplateBody.parse(body)).toEqual({
        templateId: 3,
        startDate: '2026-05-04',
        endDate: '2026-05-10',
        daysOfWeek: [1, 2, 3, 4],
      });
    });

    it('sends nothing without a template, outside the period or without a weekday', async () => {
      const modal = await openModal();
      const submit = () => userEvent.click(modal.getByRole('button', { name: /create shifts/i }));
      await submit();

      await userEvent.selectOptions(modal.getByLabelText(/template/i), '3');
      fireEvent.change(modal.getByLabelText(/end date/i), { target: { value: '2026-05-18' } });
      await submit();

      fireEvent.change(modal.getByLabelText(/end date/i), { target: { value: '2026-05-17' } });
      for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) await userEvent.click(modal.getByLabelText(day));
      await submit();

      expect(await modal.findByText(/choose at least one weekday/i)).toBeInTheDocument();
      expect(mockCreateShiftsFromTemplate).not.toHaveBeenCalled();
    });

    it("shows the server's refusal and keeps the form open", async () => {
      mockCreateShiftsFromTemplate.mockRejectedValue(new ApiError('Only a draft can be filled'));
      const modal = await openModal();
      await userEvent.selectOptions(modal.getByLabelText(/template/i), '3');
      await userEvent.click(modal.getByRole('button', { name: /create shifts/i }));
      expect(await modal.findByText('Only a draft can be filled')).toBeInTheDocument();
    });

    it('is not offered without shift.manage', async () => {
      mockPermissions = ['schedule.read'];
      render(<Schedule />);
      expect(await screen.findByText('May')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /from template/i })).not.toBeInTheDocument();
    });
  });

  // #844: only `schedules[0]`'s assignments were loaded, so a week staffed
  // under any other schedule rendered as empty.
  it("shows an assignment that belongs to the second schedule", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-05T12:00:00.000Z')); // Wednesday, midday UTC
    // This suite does not reset mocks between tests; the call assertions
    // below are about this render only.
    mockGetScheduleWithShifts.mockClear();
    // The server keeps the schedules that touch the dates asked for.
    mockGetSchedules.mockImplementation(({ startDate = '', endDate = '9999' }: ScheduleFilters) =>
      ok([
        { id: 1, name: 'July', startDate: '2026-07-01', endDate: '2026-07-31', status: 'published', createdAt: 'x', updatedAt: 'x' },
        { id: 2, name: 'August', startDate: '2026-08-01', endDate: '2026-08-31', status: 'draft', createdAt: 'x', updatedAt: 'x' },
      ].filter((s) => s.endDate >= startDate && s.startDate <= endDate))
    );
    mockGetScheduleWithShifts.mockImplementation((id: number) =>
      ok(id === 2 ? scheduleWithAssignment(2, '2026-08-06') : { ...scheduleWithAssignment(id, '2026-08-06'), shifts: [] })
    );

    render(<Schedule />);

    expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
    expect(mockGetScheduleWithShifts).toHaveBeenCalledWith(2);
    // July does not overlap the visible week, so it is not fetched at all.
    expect(mockGetScheduleWithShifts).not.toHaveBeenCalledWith(1);
  });

  // #891: the API's `HH:MM:SS` times were printed as-is ("07:00:00 - 15:00:00").
  it('shows shift times without seconds in the week view', async () => {
    render(<Schedule />);
    expect(await screen.findByText('08:00 - 16:00')).toBeInTheDocument();
    expect(screen.queryByText(/08:00:00/)).not.toBeInTheDocument();
  });

  // #946: every shift there is was a row of every week.
  it("lists only the week's shifts, with a night shift that runs into it on the first day", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-05T12:00:00.000Z')); // Wednesday, midday UTC
    const schedule = scheduleWithAssignment(1, '2026-08-06');
    const [shift] = schedule.shifts;
    mockGetScheduleWithShifts.mockResolvedValue(
      ok({
        ...schedule,
        shifts: [
          { ...shift, id: 1, date: '2026-08-01', startTime: '22:00:00', endTime: '06:00:00' }, // Saturday night
          { ...shift, id: 2, date: '2026-08-01' }, // Saturday, over before the week starts
          shift,
          { ...shift, id: 3, date: '2026-09-25' },
        ],
      })
    );

    render(<Schedule />);

    await screen.findByText('2026-08-06');
    const [, ...rows] = within(screen.getByRole('table')).getAllByRole('row');
    expect(rows).toHaveLength(2);
    const [night, sunday] = within(rows[0]).getAllByRole('cell');
    expect(night).toHaveTextContent('2026-08-01');
    expect(night).toHaveTextContent('22:00 - 06:00');
    expect(sunday).toHaveTextContent('Grace Hopper');
    expect(within(rows[0]).getAllByText('Grace Hopper')).toHaveLength(1);
    expect(screen.queryByText(/assign staff/i)).not.toBeInTheDocument();
  });

  // #1205: what a generation left open was never shown.
  it('lists the shifts of a coming schedule that still need people, with a link to staff each', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-05T12:00:00.000Z'));
    mockGetSchedules.mockResolvedValue(
      ok([{ id: 1, name: 'September', startDate: '2026-08-01', endDate: '2026-09-30', status: 'draft', createdAt: 'x', updatedAt: 'x' }])
    );
    const schedule = scheduleWithAssignment(1, '2026-09-10');
    const [shift] = schedule.shifts;
    mockGetScheduleWithShifts.mockResolvedValue(
      ok({
        ...schedule,
        shifts: [
          { ...shift, id: 1, date: '2026-08-04' }, // over
          { ...shift, id: 2, status: 'cancelled' },
          { ...shift, id: 3, minStaff: 1 }, // staffed
          ...[10, 11, 12, 13, 14, 15].map((id) => ({ ...shift, id, date: `2026-09-${id}` })),
        ],
      })
    );
    render(<Schedule />);

    expect(await screen.findByText('Shifts that still need people: 6')).toBeInTheDocument();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(5);
    expect(links[0]).toHaveTextContent('2026-09-10 08:00–16:00 (1/2)');
    expect(links[0]).toHaveAttribute('href', '/shifts?staff=10');
    expect(screen.getByText('+1 more')).toBeInTheDocument();
    cleanup();

    mockPermissions = ['schedule.read'];
    render(<Schedule />);
    expect(await screen.findByText('2026-09-10 08:00–16:00 (1/2)')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('names who is on a coming shift without a skill it requires, to whoever may assign people (#1231)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 7, 5, 12));
    const schedule = scheduleWithAssignment(1, '2026-09-10');
    const [shift] = schedule.shifts;
    const [grace] = shift.assignments;
    const staffed = { ...shift, minStaff: 1 };
    mockGetScheduleWithShifts.mockResolvedValue(
      ok({
        ...schedule,
        shifts: [
          { ...staffed, assignments: [grace, { ...grace, id: 501, userId: 1, userName: 'Ada Lovelace' }] },
          { ...staffed, id: 101, status: 'cancelled', assignments: [{ ...grace, id: 502 }] },
        ],
      })
    );
    mockGetAssignments.mockResolvedValue(ok([{ id: 500 }, { id: 502 }]));
    render(<Schedule />);

    expect(await screen.findByText('People without a skill their shift requires that day: 1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Grace Hopper: 2026-09-10 08:00–16:00' })).toHaveAttribute(
      'href',
      '/shifts?staff=100'
    );
    expect(mockGetAssignments).toHaveBeenCalledWith({ startDate: '2026-08-05', lacksSkill: 'true' });
    cleanup();

    mockGetAssignments.mockClear();
    mockPermissions = ['schedule.read'];
    render(<Schedule />);
    await screen.findByText('Week 1');
    expect(mockGetAssignments).not.toHaveBeenCalled();
  });

  it('says so when the people without a skill could not be read', async () => {
    mockGetAssignments.mockRejectedValue(new Error('unreachable'));
    render(<Schedule />);
    expect(await screen.findByText('The people without a required skill could not be loaded.')).toBeInTheDocument();
  });

  it('says which soft rules a schedule not over yet breaks and for whom, to whoever may optimize it (#1039)', async () => {
    const schedule = { id: 1, name: 'Now', startDate: '2020-01-01', endDate: '2099-12-31', status: 'draft', createdAt: 'x', updatedAt: 'x' };
    mockGetSchedules.mockResolvedValue(
      ok([schedule, { ...schedule, id: 2, endDate: '2020-01-31' }, { ...schedule, id: 3, status: 'archived' }])
    );
    mockGetSoftRuleBreaches.mockReset().mockResolvedValue(
      ok([
        { rule: 'daysOff', userId: 999, userName: 'Grace Hopper', date: null, required: 4, actual: 2 },
        { rule: 'restAfterNight', userId: 999, userName: 'Grace Hopper', date: '2026-08-05', required: 11, actual: 8 },
        { rule: 'weeklyHours', userId: 999, userName: 'Grace Hopper', date: '2026-08-03', required: 30, actual: 24 },
      ])
    );
    render(<Schedule />);

    const list = await screen.findByText('Soft rules this schedule breaks');
    expect(mockGetSoftRuleBreaches).not.toHaveBeenCalled();
    await userEvent.click(list);
    expect(await screen.findByText('Grace Hopper: 2 days off in this schedule, the contract asks for 4')).toBeInTheDocument();
    expect(
      screen.getByText('Grace Hopper: 8 h of rest between a night shift and the shift of 2026-08-05, at least 11 h are advised')
    ).toBeInTheDocument();
    expect(
      screen.getByText('Grace Hopper: 24 h in the week from 2026-08-03, the contract asks for at least 30 h')
    ).toBeInTheDocument();
    expect(mockGetSoftRuleBreaches.mock.calls).toEqual([[1]]);
    cleanup();

    mockPermissions = ['schedule.read'];
    render(<Schedule />);
    expect(await screen.findAllByText('Now')).toHaveLength(3);
    expect(mockGetSoftRuleBreaches).toHaveBeenCalledTimes(1);
  });

  it('says so when no soft rule is broken, or when that could not be read', async () => {
    render(<Schedule />);
    await userEvent.click(await screen.findByText('Soft rules this schedule breaks'));
    expect(await screen.findByText('No soft rule is broken.')).toBeInTheDocument();
    cleanup();

    mockGetSoftRuleBreaches.mockRejectedValue(new Error('unreachable'));
    render(<Schedule />);
    await userEvent.click(await screen.findByText('Soft rules this schedule breaks'));
    expect(await screen.findByText('The rules this schedule breaks could not be loaded.')).toBeInTheDocument();
  });

  it('says so when the week could not be loaded, instead of showing it as empty', async () => {
    mockGetScheduleWithShifts.mockRejectedValue(new Error('unreachable'));
    render(<Schedule />);
    expect(await screen.findByText('unreachable')).toBeInTheDocument();
    expect(screen.queryByText(/no shifts to display/i)).not.toBeInTheDocument();
  });

  it("renders today's shift in the monthly calendar grid", async () => {
    render(<Schedule />);
    await screen.findByRole('heading', { name: /schedule management/i });

    await userEvent.click(screen.getByRole('button', { name: /month/i }));
    const table = await screen.findByRole('table', { name: /monthly shift calendar/i });

    // The fixture shift starts at 08:00 in department "Emergency Medicine" (id 10),
    // dated today — it should render as a badge somewhere in the grid.
    expect(within(table).getAllByText((_, el) => el?.tagName === 'SPAN' && (el.textContent ?? '').includes('08:00')).length).toBeGreaterThan(0);
  });

  it('shows a cancelled shift as cancelled', expectCancelledIsNoWork);

  it('names the arrows after the period they move by', async () => {
    render(<Schedule />);
    await screen.findByRole('heading', { name: /schedule management/i });
    expect(screen.getByRole('button', { name: 'Previous week' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next week' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /month/i }));

    expect(screen.getByRole('button', { name: 'Previous month' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next month' })).toBeInTheDocument();
  });

  it('fetches a fresh date range when navigating to the next month', async () => {
    render(<Schedule />);
    await screen.findByRole('heading', { name: /schedule management/i });

    await userEvent.click(screen.getByRole('button', { name: /month/i }));
    await screen.findByRole('table', { name: /monthly shift calendar/i });
    const callsBefore = mockGetShifts.mock.calls.length;

    await userEvent.click(screen.getByRole('button', { name: 'Next month' }));

    expect(mockGetShifts.mock.calls.length).toBeGreaterThan(callsBefore);
    const lastCallArgs = mockGetShifts.mock.calls[mockGetShifts.mock.calls.length - 1][0];
    expect(lastCallArgs).toHaveProperty('startDate');
    expect(lastCallArgs).toHaveProperty('endDate');
  });

  it('filters the monthly grid by department through the request, not the response', async () => {
    mockGetDepartments.mockResolvedValueOnce(
      ok([
        { id: 10, name: 'Emergency Medicine' },
        { id: 20, name: 'Operations' },
      ])
    );
    // The endpoint accepts departmentId, so the grid asks the server for the
    // narrowed set instead of fetching everything and discarding rows. The
    // fixture shift belongs to department 10, so a request for 20 comes back
    // empty and the grid clears.
    mockGetShifts.mockImplementation((filters: { departmentId?: number } = {}) =>
      Promise.resolve(
        ok(filters.departmentId && filters.departmentId !== 10 ? [] : [monthShiftFixture])
      )
    );

    render(<Schedule />);
    await screen.findByRole('heading', { name: /schedule management/i });

    await userEvent.click(screen.getByRole('button', { name: /month/i }));
    const table = await screen.findByRole('table', { name: /monthly shift calendar/i });
    expect(within(table).getAllByText((_, el) => el?.tagName === 'SPAN' && (el.textContent ?? '').includes('08:00')).length).toBeGreaterThan(0);

    await userEvent.selectOptions(screen.getByRole('combobox'), '20');

    await waitFor(() => {
      const lastArgs = mockGetShifts.mock.calls[mockGetShifts.mock.calls.length - 1][0];
      expect(lastArgs).toMatchObject({ departmentId: 20 });
    });
    await waitFor(() => {
      expect(
        within(table).queryAllByText((_, el) => el?.tagName === 'SPAN' && (el.textContent ?? '').includes('08:00')).length
      ).toBe(0);
    });
  });

  describe('public holidays (#1244)', () => {
    const holiday = (name: string) => ({ id: 1, orgUnitId: 1, orgUnitName: 'Hospital', date: toLocalDateString(new Date()), name });

    beforeEach(() => {
      mockPermissions = [...ALL_CODES, 'org_unit.read'];
      mockGetDepartments.mockResolvedValue(
        ok([
          { id: 10, name: 'Emergency Medicine', orgUnitId: 3 },
          { id: 20, name: 'Operations', orgUnitId: 4 },
          { id: 30, name: 'Volunteers' },
        ])
      );
      mockListHolidays.mockReset().mockImplementation((unitId: number) =>
        ok(unitId === 3 ? [holiday('Republic Day')] : [holiday('Republic Day'), holiday('Patron saint')])
      );
    });

    it('names those of every department once on their day, and only those of the chosen one', async () => {
      render(<Schedule />);
      expect(await screen.findByRole('columnheader', { name: /Republic Day, Patron saint$/ })).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: /month/i }));
      const table = await screen.findByRole('table', { name: /monthly shift calendar/i });
      expect(within(table).getByText('Republic Day, Patron saint')).toBeInTheDocument();

      await userEvent.selectOptions(screen.getByRole('combobox'), '10');
      expect(await within(table).findByText('Republic Day')).toBeInTheDocument();
      expect(mockListHolidays.mock.calls).toEqual([[3], [4]]);
    });

    it('says when they could not be loaded', async () => {
      mockListHolidays.mockRejectedValue(new Error('No holidays today'));
      render(<Schedule />);
      expect(await screen.findByText('No holidays today')).toBeInTheDocument();
    });

    it('does not ask for them on behalf of someone who may not read the organization', async () => {
      mockPermissions = ALL_CODES;
      render(<Schedule />);
      expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
      expect(mockListHolidays).not.toHaveBeenCalled();
    });

    it('names them in the day lists of a phone', async () => {
      const matchMedia = window.matchMedia;
      window.matchMedia = (() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })) as never;
      try {
        render(<Schedule />);
        expect(await screen.findByText('Republic Day, Patron saint')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: /month/i }));
        expect(await screen.findAllByText('No shifts')).not.toHaveLength(0);
        expect(screen.getByText('Republic Day, Patron saint')).toBeInTheDocument();
      } finally {
        window.matchMedia = matchMedia;
      }
    });
  });

  describe('at phone viewport width', () => {
    // The week/month grid has a column per day, which cannot be reflowed into
    // something usable at phone width by CSS alone. Below the breakpoint the
    // page renders the same data as a day-by-day agenda list instead — this
    // stubs `matchMedia` to report "narrow" so that path is exercised.
    const originalMatchMedia = window.matchMedia;

    beforeEach(() => {
      window.matchMedia = (query: string) =>
        ({
          matches: true,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList;
    });

    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it('renders the week view as an agenda list instead of a wide grid', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-08-05T12:00:00.000Z')); // Wednesday, midday UTC

      mockGetScheduleWithShifts.mockResolvedValue(ok(scheduleWithAssignment(1, '2026-08-06'))); // Thursday

      render(<Schedule />);
      await screen.findByRole('heading', { name: /schedule management/i });

      // No wide multi-column grid at all — one card per day instead.
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
    });

    it('opens the staffing of an empty shift', async () => {
      showEmptyShift();
      render(<Schedule />);
      await openStaffingFromTheGrid();
    });

    it('shows a cancelled shift as cancelled', expectCancelledIsNoWork);

    it('renders the month view as a day list instead of a 7-column grid', async () => {
      render(<Schedule />);
      await screen.findByRole('heading', { name: /schedule management/i });

      await userEvent.click(screen.getByRole('button', { name: /month/i }));

      expect(screen.queryByRole('table', { name: /monthly shift calendar/i })).not.toBeInTheDocument();
      expect(
        await screen.findByText((_, el) => el?.tagName === 'SPAN' && (el.textContent ?? '').includes('08:00'))
      ).toBeInTheDocument();
    });
  });
});

