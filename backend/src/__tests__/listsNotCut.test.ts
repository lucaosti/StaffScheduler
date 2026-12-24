/**
 * A list with more rows than it may return is refused, never cut (#1215).
 * Shifts and assignments have the same test beside their other filters.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { AttendanceService } from '../services/AttendanceService';
import { DepartmentService } from '../services/DepartmentService';
import { EmployeeLoanService } from '../services/EmployeeLoanService';
import { OnCallService } from '../services/OnCallService';
import { PolicyExceptionService } from '../services/PolicyExceptionService';
import { PolicyService } from '../services/PolicyService';
import { ScheduleService } from '../services/ScheduleService';
import { ShiftSwapOfferService } from '../services/ShiftSwapOfferService';
import { ShiftSwapService } from '../services/ShiftSwapService';
import { ShiftTemplateService } from '../services/ShiftTemplateService';
import { TimeOffService } from '../services/TimeOffService';
import { TimesheetService } from '../services/TimesheetService';
import { UserService } from '../services/UserService';

const lists: Array<[string, (pool: Pool) => Promise<unknown>]> = [
  ['attendance records', (pool) => new AttendanceService(pool).list()],
  ['departments', (pool) => new DepartmentService(pool).getAllDepartments()],
  ['loans', (pool) => new EmployeeLoanService(pool).list()],
  ['on-call periods', (pool) => new OnCallService(pool).listPeriods()],
  ['on-call periods', (pool) => new OnCallService(pool).listForUser(1)],
  ['exception requests', (pool) => new PolicyExceptionService(pool).list()],
  ['policies', (pool) => new PolicyService(pool).list()],
  ['schedules', (pool) => new ScheduleService(pool).getAllSchedules()],
  ['open shifts', (pool) => new ShiftSwapOfferService(pool, new ShiftSwapService(pool)).listOpenOffers(1, [1])],
  ['swap requests', (pool) => new ShiftSwapService(pool).list()],
  ['shift templates', (pool) => new ShiftTemplateService(pool).getAllShiftTemplates()],
  ['time-off requests', (pool) => new TimeOffService(pool).list()],
  ['closed periods', (pool) => new TimesheetService(pool).listPeriods()],
  ['users', (pool) => new UserService(pool).getAllUsers()],
];

it.each(lists)('refuses too many %s', async (what, list) => {
  const execute = jest.fn().mockResolvedValue([Array(5001).fill({}), null]);
  await expect(list({ execute } as unknown as Pool)).rejects.toThrow(`Too many ${what} match this query`);
  expect(execute.mock.calls[0][0]).toMatch(/LIMIT 5001$/);
});
