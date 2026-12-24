import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { createUserBody, updateUserBody } from '@staff-scheduler/shared';
import { ApiError } from '../../services/apiUtils';

const mockGetEmployees = jest.fn();
const mockCreateEmployee = jest.fn();
const mockImportEmployees = jest.fn();
const mockUpdateEmployee = jest.fn();
const mockDeleteEmployee = jest.fn();
const mockGetDepartments = jest.fn();
const mockGetEmployeeSkills = jest.fn();
const mockSaveEmployeeSkill = jest.fn();
const mockRemoveEmployeeSkill = jest.fn();
const mockGetSkills = jest.fn();
const mockGetPersonLimits = jest.fn();
const mockSavePersonLimits = jest.fn();

jest.mock('../../services/preferencesService', () => ({
  __esModule: true,
  getPersonLimits: (...args: unknown[]) => mockGetPersonLimits(...args),
  savePersonLimits: (...args: unknown[]) => mockSavePersonLimits(...args),
}));

jest.mock('../../services/employeeService', () => ({
  __esModule: true,
  getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
  createEmployee: (...args: unknown[]) => mockCreateEmployee(...args),
  importEmployees: (...args: unknown[]) => mockImportEmployees(...args),
  updateEmployee: (...args: unknown[]) => mockUpdateEmployee(...args),
  deleteEmployee: (...args: unknown[]) => mockDeleteEmployee(...args),
  getEmployeeSkills: (...args: unknown[]) => mockGetEmployeeSkills(...args),
  saveEmployeeSkill: (...args: unknown[]) => mockSaveEmployeeSkill(...args),
  removeEmployeeSkill: (...args: unknown[]) => mockRemoveEmployeeSkill(...args),
}));

jest.mock('../../services/userAccountService', () => ({
  __esModule: true,
  getUserAccount: async (id: number) => ({ success: true, data: { id, futureShifts: 2, futureOnCallPeriods: 0 } }),
}));

jest.mock('../../services/skillService', () => ({
  __esModule: true,
  getSkills: (...args: unknown[]) => mockGetSkills(...args),
}));

jest.mock('../../services/departmentService', () => ({
  __esModule: true,
  getDepartments: (...args: unknown[]) => mockGetDepartments(...args),
}));

jest.mock('../../hooks/useOrg', () => ({
  useOrgUnitsQuery: () => ({ data: { units: [{ id: 4, name: 'Clinic', isActive: true }] } }),
}));

let mockPermissions: string[];
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, permissions: mockPermissions } }),
}));

const Employees = require('./Employees').default;

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

/** Answers like the server: one filtered page, and the total that match. */
const servePages = (people: { email: string; departmentIds?: number[]; [field: string]: unknown }[]) =>
  mockGetEmployees.mockImplementation(
    ({ search = '', department, page, pageSize }: { search?: string; department?: string; page: number; pageSize: number }) => {
      const matching = people.filter(
        (p) =>
          p.email.includes(search.toLowerCase()) &&
          (!department || p.departmentIds?.includes(Number(department)))
      );
      return Promise.resolve({
        success: true,
        data: matching.slice((page - 1) * pageSize, page * pageSize),
        meta: { total: matching.length },
      });
    }
  );

describe('<Employees />', () => {
  beforeEach(() => {
    mockPermissions = ['employee.read', 'employee.manage'];
    jest.spyOn(window, 'alert').mockImplementation(() => undefined);

    servePages([
      {
        id: 1,
        employeeId: 'E-001',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        department: 'Emergency Medicine',
        departmentIds: [1, 3],
        phone: '555-0100',
        position: 'Senior Physician',
        employeeType: 'full-time',
        hourlyRate: 55.5,
        maxHoursPerWeek: 40,
        isActive: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 2,
        employeeId: 'E-002',
        firstName: 'Grace',
        lastName: 'Hopper',
        email: 'grace@example.com',
        department: 'Radiology',
        departmentIds: [2],
        position: 'Nurse',
        employeeType: 'part-time',
        hourlyRate: 33.25,
        maxHoursPerWeek: 24,
        isActive: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);
    mockGetDepartments.mockResolvedValue(ok([
      { id: 1, name: 'Emergency Medicine', orgUnitId: 7, isActive: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      { id: 2, name: 'Radiology', isActive: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    ]));
    mockCreateEmployee.mockResolvedValue(ok({ id: 99 }));
    mockUpdateEmployee.mockResolvedValue(ok({ id: 1 }));
    mockDeleteEmployee.mockResolvedValue(ok(undefined));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('offers a reader no write action, on the list or when it is empty', async () => {
    mockPermissions = ['employee.read'];
    mockGetEmployeeSkills.mockResolvedValue(ok([{ id: 5, name: 'Triage', proficiencyLevel: 2, validFrom: null, validUntil: null }]));
    mockGetSkills.mockResolvedValue(ok([]));
    render(<Employees />);
    expect(await screen.findByText(/Ada Lovelace/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add|import|edit|delete/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Hourly Rate' })).not.toBeInTheDocument();

    // The skills stay readable, without the controls that change them.
    await userEvent.click(screen.getByRole('button', { name: 'Skills of Ada Lovelace' }));
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('Triage')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Level of Triage')).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: /remove|add/i })).not.toBeInTheDocument();

    servePages([]);
    cleanup();
    render(<Employees />);
    expect(await screen.findByText('No employees found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add/i })).not.toBeInTheDocument();
  });

  it('filters, opens modals, and triggers create/update/delete flows', async () => {
    render(<Employees />);
    expect(await screen.findByRole('heading', { name: /employees/i })).toBeInTheDocument();

    // Search filter
    const search = screen.getByPlaceholderText(/search employees/i);
    await userEvent.type(search, 'Ada');
    expect(screen.getByText(/Ada Lovelace/)).toBeInTheDocument();
    // The page also refetches on every searchTerm change; we only assert the matching row is present.

    // The department filter offers every department and is applied by the server.
    const deptSelect = screen.getAllByRole('combobox')[0]; // first combobox is the department filter
    await userEvent.selectOptions(deptSelect, 'Emergency Medicine');
    await waitFor(() => expect(screen.queryByText(/Grace Hopper/)).not.toBeInTheDocument());
    expect(screen.getByText(/Ada Lovelace/)).toBeInTheDocument();

    // Clear the filters so we can operate on the full table again.
    fireEvent.change(search, { target: { value: '' } });
    await userEvent.selectOptions(deptSelect, '');
    expect(await screen.findByText(/Grace Hopper/)).toBeInTheDocument();

    // Edit flow opens modal with defaults and submits update
    const rows = screen.getAllByRole('row');
    const adaRow = rows.find((r) => within(r).queryByText(/Ada Lovelace/));
    expect(adaRow).toBeTruthy();
    const editBtn = within(adaRow as HTMLElement).getByTitle(/edit employee/i);
    await userEvent.click(editBtn);
    expect(screen.getByText(/Edit Employee/i)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText(/first name/i));
    await userEvent.type(screen.getByLabelText(/first name/i), 'Ada2');
    await userEvent.click(screen.getByRole('button', { name: /update employee/i }));
    expect(mockUpdateEmployee).toHaveBeenCalled();

    // Create flow (Add Employee)
    await userEvent.click(screen.getByRole('button', { name: /add employee/i }));
    expect(screen.getByText(/Add New Employee/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/employee id/i), 'E-003');
    await userEvent.type(screen.getByLabelText(/^email \*/i), 'new@example.com');
    await userEvent.type(screen.getByLabelText(/first name/i), 'New');
    await userEvent.type(screen.getByLabelText(/last name/i), 'Person');
    await userEvent.click(screen.getByLabelText('Set an initial password'));
    await userEvent.type(screen.getByLabelText('Initial password'), 'Password1!');
    await userEvent.selectOptions(screen.getByLabelText(/^department$/i), '1');
    await userEvent.type(screen.getByLabelText(/^position$/i), 'Engineer');
    await userEvent.click(screen.getByRole('button', { name: /create employee/i }));
    expect(mockCreateEmployee).toHaveBeenCalled();

    // Asserting only that the service was called is what let a broken flow
    // pass: the form collected no password, which createUserBody requires, so
    // every real creation was rejected with a 400 while this test stayed
    // green. Validate the payload the form actually built against the schema
    // the server enforces.
    const sent = mockCreateEmployee.mock.calls[0][0];
    const parsed = createUserBody.safeParse(sent);
    expect(parsed.success).toBe(true);
    // The department brings its own org unit, so none was asked for.
    expect(sent).toMatchObject({ departmentIds: [1], orgUnitId: undefined });

    // The list now searches for the new person, whatever page they sort onto.
    await waitFor(() => expect(search).toHaveValue('new@example.com'));
    fireEvent.change(search, { target: { value: '' } });

    // Delete flow: click delete button, confirm via modal
    const adaAgain = (await screen.findByText(/Ada Lovelace/)).closest('tr') as HTMLElement;
    const delBtn = within(adaAgain).getByTitle(/delete employee/i);
    await userEvent.click(delBtn);
    // ConfirmModal should now be visible
    const confirmModal = await screen.findByRole('dialog');
    expect(await within(confirmModal).findByText(/Left without this person: future shifts 2, on-call periods 0\./)).toBeInTheDocument();
    await userEvent.click(within(confirmModal).getByRole('button', { name: /^delete$/i }));
    expect(mockDeleteEmployee).toHaveBeenCalled();
  });

  it('invites a new employee by default, and shows the link when the system sends no email', async () => {
    const link = 'https://app.example/set-password#token=t';
    mockCreateEmployee.mockClear().mockResolvedValue(ok({ id: 99, email: 'new@example.com', invitationLink: link }));
    render(<Employees />);
    await userEvent.click(await screen.findByRole('button', { name: /add employee/i }));
    await userEvent.type(screen.getByLabelText(/employee id/i), 'E-003');
    await userEvent.type(screen.getByLabelText(/^email \*/i), 'new@example.com');
    await userEvent.type(screen.getByLabelText(/first name/i), 'New');
    await userEvent.type(screen.getByLabelText(/last name/i), 'Person');
    // Radiology belongs to no org unit, so the form asks for one, as with no department.
    expect(screen.getByLabelText('Org unit')).toBeRequired();
    await userEvent.selectOptions(screen.getByLabelText(/^department$/i), '1');
    expect(screen.queryByLabelText('Org unit')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText(/^department$/i), '2');
    await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Clinic');
    await userEvent.click(screen.getByRole('button', { name: /create employee/i }));

    expect(await screen.findByLabelText(/give new@example\.com this one-time link/i)).toHaveValue(link);
    const sent = JSON.parse(JSON.stringify(mockCreateEmployee.mock.calls[0][0]));
    expect(createUserBody.parse(sent)).toEqual(sent);
    expect(sent).toMatchObject({ sendInvitation: true, departmentIds: [2], orgUnitId: 4 });
  });

  describe('editing', () => {
    /** Edits Ada and returns what the page sent, after checking the server's schema accepts and keeps all of it. */
    const editAda = async (change: () => Promise<void>) => {
      render(<Employees />);
      const row = (await screen.findByText(/Ada Lovelace/)).closest('tr') as HTMLElement;
      await userEvent.click(within(row).getByTitle(/edit employee/i));
      await change();
      await userEvent.click(screen.getByRole('button', { name: /update employee/i }));
      const sent = JSON.parse(JSON.stringify(mockUpdateEmployee.mock.calls[0][1]));
      expect(updateUserBody.parse(sent)).toEqual(sent);
      return sent;
    };

    beforeEach(() => mockUpdateEmployee.mockClear());

    it('sends the new primary department, keeping the others, and null for cleared fields', async () => {
      const sent = await editAda(async () => {
        await userEvent.selectOptions(screen.getByLabelText(/^department$/i), '2');
        await userEvent.clear(screen.getByLabelText(/^phone$/i));
        await userEvent.clear(screen.getByLabelText(/^position$/i));
        await userEvent.clear(screen.getByLabelText(/^hourly rate/i));
      });
      expect(sent).toEqual({
        employeeId: 'E-001',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        phone: null,
        position: null,
        hourlyRate: null,
        departmentIds: [2, 3],
      });
    });

    it('leaves out an hourly rate the server did not show, so that saving keeps it', async () => {
      servePages([{ id: 1, employeeId: 'E-001', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', isActive: true }]);
      const sent = await editAda(async () => {
        expect(screen.queryByLabelText(/^hourly rate/i)).not.toBeInTheDocument();
      });
      expect(sent).not.toHaveProperty('hourlyRate');
    });

    it('leaves the departments out when they were not changed', async () => {
      const sent = await editAda(() => userEvent.type(screen.getByLabelText(/first name/i), '2'));
      expect(sent).not.toHaveProperty('departmentIds');
    });
  });

  it('keeps the form open with the reason of a refused save, and drops it on closing', async () => {
    mockUpdateEmployee.mockRejectedValueOnce(new Error('Field policy: phone — Include the area code'));
    render(<Employees />);
    const edit = async () => {
      const row = (await screen.findByText(/Ada Lovelace/)).closest('tr') as HTMLElement;
      await userEvent.click(within(row).getByTitle(/edit employee/i));
    };
    await edit();
    await userEvent.click(screen.getByRole('button', { name: /update employee/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Include the area code');

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await edit();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows why a deletion was refused', async () => {
    mockDeleteEmployee.mockRejectedValueOnce(new Error('You cannot delete yourself'));
    render(<Employees />);
    const row = (await screen.findByText(/Ada Lovelace/)).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByTitle(/delete employee/i));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^delete$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You cannot delete yourself');
  });

  // #943: only the first 50 people were ever reachable, and the count and the
  // department filter were built from them.
  it('pages through everyone and counts them all', async () => {
    servePages(
      Array.from({ length: 80 }, (_, i) => ({
        id: i + 1,
        firstName: 'Person',
        lastName: String(i + 1),
        email: `p${i + 1}@example.com`,
        isActive: true,
      }))
    );
    render(<Employees />);

    expect(await screen.findByText('50 of 80 employees')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /next page/i }));
    expect(await screen.findByText('Person 80')).toBeInTheDocument();

    // A filter starts again from its first page.
    await userEvent.type(screen.getByPlaceholderText(/search employees/i), 'p7@');
    expect(await screen.findByText('Person 7')).toBeInTheDocument();
  });

  it('imports a CSV file once its refused row is corrected', async () => {
    const link = 'https://app.example/set-password#token=t';
    mockImportEmployees
      .mockRejectedValueOnce(
        new ApiError('Some rows cannot be imported', 400, 'IMPORT_INVALID', undefined, undefined, [
          { row: 3, message: 'Missing lastName' },
        ])
      )
      .mockResolvedValueOnce(ok({ inserted: 2, errors: [], invitationLinks: [{ email: 'new@x.com', link }] }));
    const csvFile = (text: BlobPart) => new File([text], 'people.csv', { type: 'text/csv' });

    render(<Employees />);
    await userEvent.click(await screen.findByRole('button', { name: 'Import CSV' }));
    const dialog = screen.getByRole('dialog', { name: 'Import employees' });
    const submit = within(dialog).getByRole('button', { name: 'Import' });
    expect(within(dialog).getByRole('link', { name: 'Download a template' })).toHaveAttribute(
      'href',
      `data:text/csv;charset=utf-8,${encodeURIComponent('email,firstName,lastName,role,employeeId,phone,position,hourlyRate\r\n')}`
    );

    // The file alone is not enough: everyone in it needs an org unit.
    await userEvent.upload(within(dialog).getByLabelText('CSV file'), csvFile('wrong'));
    expect(submit).toBeDisabled();
    await userEvent.selectOptions(within(dialog).getByLabelText('Org unit'), 'Clinic');
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);
    expect(mockImportEmployees).toHaveBeenLastCalledWith('wrong', 4, { sendInvitation: true });
    expect(await within(dialog).findByText('Row 3: Missing lastName')).toBeInTheDocument();

    await userEvent.upload(within(dialog).getByLabelText('CSV file'), csvFile('right'));
    await waitFor(() => expect(within(dialog).queryByText('Row 3: Missing lastName')).not.toBeInTheDocument());
    await waitFor(() => expect(submit).toBeEnabled());

    // 0xE8 alone is an accented letter in the encoding of older Excel files, and not UTF-8.
    await userEvent.upload(within(dialog).getByLabelText('CSV file'), csvFile(new Uint8Array([0xe8])));
    expect(await within(dialog).findByText(/This file is not saved as UTF-8/)).toBeInTheDocument();
    expect(submit).toBeDisabled();

    await userEvent.upload(within(dialog).getByLabelText('CSV file'), csvFile('right'));
    await waitFor(() => expect(submit).toBeEnabled());
    expect(within(dialog).queryByText(/This file is not saved as UTF-8/)).not.toBeInTheDocument();
    await userEvent.click(submit);
    expect(mockImportEmployees).toHaveBeenLastCalledWith('right', 4, { sendInvitation: true });
    expect(await screen.findByText('Rows imported: 2')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/give new@x\.com this one-time link/i)).toHaveValue(link);
  });

  // #1024: the skills of a person could only be set through the API.
  it("adds a skill, changes a level and removes a skill in the person's dialog", async () => {
    mockGetEmployeeSkills.mockResolvedValue(
      ok([{ id: 5, name: 'Triage', description: null, proficiencyLevel: 2, validFrom: null, validUntil: null }])
    );
    mockGetSkills.mockResolvedValue(ok([{ id: 5, name: 'Triage' }, { id: 6, name: 'ICU' }]));
    mockSaveEmployeeSkill.mockResolvedValue(ok(undefined));
    mockRemoveEmployeeSkill.mockResolvedValue(ok(undefined));
    render(<Employees />);
    await userEvent.click(await screen.findByRole('button', { name: 'Skills of Ada Lovelace' }));

    const dialog = await screen.findByRole('dialog', { name: 'Skills: Ada Lovelace' });
    const level = await within(dialog).findByLabelText('Level of Triage');
    expect(level).toHaveValue('2');
    await userEvent.selectOptions(level, '4');
    expect(mockSaveEmployeeSkill).toHaveBeenLastCalledWith(1, {
      skillId: 5, proficiencyLevel: 4, validFrom: null, validUntil: null,
    });

    // A skill already held is not offered again.
    const picker = within(dialog).getByLabelText('Skill');
    expect(within(picker).queryByRole('option', { name: 'Triage' })).not.toBeInTheDocument();
    await userEvent.selectOptions(picker, 'ICU');
    await userEvent.selectOptions(within(dialog).getByLabelText('Level'), '3');
    await userEvent.type(within(dialog).getByLabelText('Valid until'), '2030-06-30');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add skill' }));
    expect(mockSaveEmployeeSkill).toHaveBeenLastCalledWith(1, {
      skillId: 6, proficiencyLevel: 3, validFrom: null, validUntil: '2030-06-30',
    });

    await waitFor(() => expect(picker).toHaveValue(''));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove Triage' }));
    expect(mockRemoveEmployeeSkill).toHaveBeenCalledWith(1, 5);
  });

  // #1057: a lapsed certificate looked like any other skill.
  it('marks an expired skill and saves a renewal once the date is complete', async () => {
    mockSaveEmployeeSkill.mockReset().mockResolvedValue(ok(undefined));
    mockGetEmployeeSkills.mockResolvedValue(
      ok([{ id: 5, name: 'Triage', description: null, proficiencyLevel: 2, validFrom: null, validUntil: '2020-01-31' }])
    );
    mockGetSkills.mockResolvedValue(ok([]));
    render(<Employees />);
    await userEvent.click(await screen.findByRole('button', { name: 'Skills of Ada Lovelace' }));

    expect(await screen.findByText('Expired')).toBeInTheDocument();
    const until = screen.getByLabelText('Triage valid until');
    expect(until).toHaveValue('2020-01-31');
    fireEvent.change(until, { target: { value: '2040-01-31' } });
    fireEvent.blur(until);
    await waitFor(() => expect(mockSaveEmployeeSkill).toHaveBeenCalled());
    // One call: typing the date saved nothing.
    expect(mockSaveEmployeeSkill.mock.calls).toEqual([[1, {
      skillId: 5, proficiencyLevel: 2, validFrom: null, validUntil: '2040-01-31',
    }]]);
  });

  it('shows why the server refused a skill change', async () => {
    mockGetEmployeeSkills.mockResolvedValue(
      ok([{ id: 5, name: 'Triage', description: null, proficiencyLevel: 2, validFrom: null, validUntil: null }])
    );
    mockGetSkills.mockResolvedValue(ok([]));
    mockRemoveEmployeeSkill.mockRejectedValue(new Error('Insufficient permissions'));
    render(<Employees />);
    await userEvent.click(await screen.findByRole('button', { name: 'Skills of Ada Lovelace' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Triage' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Insufficient permissions');
  });

  describe('the limits of a person', () => {
    const limits = {
      maxHoursPerWeek: { value: 36, source: 'policy' },
      maxConsecutiveDays: { value: 6, source: 'default' },
      minRestHoursBetweenShifts: { value: 11, source: 'contract' },
    };
    const openLimits = async () => {
      mockPermissions = ['employee.read', 'preferences.manage'];
      render(<Employees />);
      await userEvent.click(await screen.findByRole('button', { name: 'Limits of Ada Lovelace' }));
      return within(await screen.findByRole('dialog', { name: 'Limits: Ada Lovelace' }));
    };

    beforeEach(() => {
      mockGetPersonLimits.mockReset().mockResolvedValue(ok({ preferences: null, limits }));
      mockSavePersonLimits.mockReset().mockResolvedValue(ok({}));
    });

    it('shows what applies today and where it comes from', async () => {
      const dialog = await openLimits();
      const rest = await dialog.findByRole('row', { name: /rest between shifts/i });
      expect(rest).toHaveTextContent('11');
      expect(rest).toHaveTextContent('Contract');
      expect(dialog.getByRole('row', { name: /hours per week/i })).toHaveTextContent('Organization policy');
      expect(mockGetPersonLimits).toHaveBeenCalledWith(1);
    });

    it('starts from what applies, saves the values and shows the answer again', async () => {
      const dialog = await openLimits();
      const hours = await dialog.findByLabelText('Hours per week, at most');
      await waitFor(() => expect(hours).toHaveValue(36));
      expect(dialog.getByLabelText('Consecutive days, at most')).toHaveValue(6);

      await userEvent.clear(hours);
      await userEvent.type(hours, '24');
      await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

      expect(await dialog.findByRole('status')).toHaveTextContent('Saved');
      expect(mockSavePersonLimits).toHaveBeenCalledWith(1, { maxHoursPerWeek: 24, maxConsecutiveDays: 6 });
      await waitFor(() => expect(mockGetPersonLimits).toHaveBeenCalledTimes(2));
    });

    it('refuses a value the API would refuse', async () => {
      const dialog = await openLimits();
      const days = await dialog.findByLabelText('Consecutive days, at most');
      await waitFor(() => expect(days).toHaveValue(6));
      await userEvent.clear(days);
      await userEvent.type(days, '15');
      await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

      expect(await dialog.findByText('Enter a whole number from 1 to 14.')).toBeInTheDocument();
      expect(mockSavePersonLimits).not.toHaveBeenCalled();
    });

    it('is not offered without preferences.manage', async () => {
      render(<Employees />);
      await screen.findByRole('button', { name: 'Skills of Ada Lovelace' });
      expect(screen.queryByRole('button', { name: 'Limits of Ada Lovelace' })).not.toBeInTheDocument();
    });
  });

  it('shows the empty-state CTA when no employees exist', async () => {
    mockGetEmployees.mockResolvedValueOnce(ok([]));
    render(<Employees />);
    expect(await screen.findByText(/No employees found/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /add first employee/i }));
    expect(screen.getByText(/Add New Employee/i)).toBeInTheDocument();
  });
});

