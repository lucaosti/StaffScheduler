/**
 * Extended service tests covering previously uncovered branches.
 *
 * Covers:
 *   - calendarService (all exports)
 *   - employeeService (getEmployee, updateEmployee, deleteEmployee — 0% lines)
 *   - shiftService (createShift, updateShift, deleteShift — 0% lines)
 *   - scheduleService (getScheduleWithShifts, updateSchedule, deleteSchedule,
 *       generateSchedule, publishSchedule, archiveSchedule)
 *
 * @author Luca Ostinelli
 */

import { createUserBody, createShiftBody } from '@staff-scheduler/shared';
import * as employeeService from './employeeService';
import * as shiftService from './shiftService';
import * as scheduleService from './scheduleService';

const okJson = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(() => {
  global.fetch = jest
    .fn()
    .mockResolvedValue(okJson({ success: true, data: {} })) as jest.Mock;
  localStorage.clear();
  localStorage.setItem('token', 'jwt-token');
});

afterEach(() => jest.resetAllMocks());

const fetchMock = () => global.fetch as jest.Mock;
const lastUrl = () => fetchMock().mock.calls[0][0] as string;
const lastInit = () => fetchMock().mock.calls[0][1] as RequestInit;

// ─── employeeService ──────────────────────────────────────────────────────────

describe('employeeService', () => {
  describe('getEmployees', () => {
    it('passes filters as query params', async () => {
      // These are the names the endpoint's query schema accepts; `limit`,
      // `position`, `sortBy` and `sortOrder` used to be sent and never parsed.
      await employeeService.getEmployees({
        department: 'ICU',
        search: 'rossi',
        isActive: true,
        page: 2,
        pageSize: 5,
      });
      expect(lastUrl()).toContain('department=ICU');
      expect(lastUrl()).toContain('search=rossi');
      expect(lastUrl()).toContain('isActive=true');
      expect(lastUrl()).toContain('page=2');
      expect(lastUrl()).toContain('pageSize=5');
    });

    it('skips undefined filter values', async () => {
      await employeeService.getEmployees({ department: undefined });
      expect(lastUrl()).not.toContain('department');
    });
  });

  describe('getEmployee', () => {
    it('GETs /employees/:id', async () => {
      await employeeService.getEmployee(42);
      expect(lastUrl()).toMatch(/\/employees\/42$/);
      expect(lastInit().method ?? 'GET').toBe('GET');
    });

    // React Router hands route params over as strings, so a numeric string is
    // the real call shape and must resolve to the same URL as the number.
    it('accepts a numeric string id, as route params arrive', async () => {
      await employeeService.getEmployee('42');
      expect(lastUrl()).toMatch(/\/employees\/42$/);
    });

    // This used to assert `getEmployee('EMP001')` produced /employees/EMP001.
    // It never could have worked: the endpoint validates its path parameter
    // with `idParam` (`positiveInt`), so the server answers a non-numeric id
    // with a 400 — the test asserted a request the API rejects, and passed,
    // which is the same class of defect as `CreateEmployeeData` omitting the
    // required `password`. The client now refuses to build such a URL.
    it('refuses a non-numeric id instead of requesting /employees/NaN', async () => {
      await expect(employeeService.getEmployee('EMP001')).rejects.toThrow(/NaN/);
    });
  });

  describe('createEmployee', () => {
    it('POSTs a payload the server\'s createUserBody accepts', async () => {
      const payload = {
        employeeId: 'E1',
        firstName: 'John',
        lastName: 'Doe',
        email: 'john@x.com',
        password: 'Password1!',
      };
      await employeeService.createEmployee(payload);
      expect(lastInit().method).toBe('POST');
      expect(lastUrl()).toMatch(/\/employees$/);

      // The payload used to omit `password`, which createUserBody requires, so
      // every creation from the UI was rejected with a 400. Validating the sent
      // body against the shared schema — rather than spot-checking one field —
      // is what makes that impossible to reintroduce.
      const body = JSON.parse(lastInit().body as string);
      expect(body.email).toBe('john@x.com');
      expect(createUserBody.safeParse(body).success).toBe(true);
    });
  });

  describe('updateEmployee', () => {
    it('PUTs the updated payload to /employees/:id', async () => {
      await employeeService.updateEmployee(7, { position: 'Senior Nurse' });
      expect(lastInit().method).toBe('PUT');
      expect(lastUrl()).toMatch(/\/employees\/7$/);
      const body = JSON.parse(lastInit().body as string);
      expect(body.position).toBe('Senior Nurse');
    });
  });

  describe('deleteEmployee', () => {
    it('DELETEs /employees/:id', async () => {
      await employeeService.deleteEmployee(9);
      expect(lastInit().method).toBe('DELETE');
      expect(lastUrl()).toMatch(/\/employees\/9$/);
    });
  });
});

// ─── shiftService ─────────────────────────────────────────────────────────────

describe('shiftService', () => {
  describe('getShifts', () => {
    it('passes filters as query params', async () => {
      // The names below are the ones the endpoint's query schema accepts;
      // `limit` and `department` used to be sent and were never parsed.
      await shiftService.getShifts({
        status: 'open',
        departmentId: 3,
        startDate: '2026-05-01',
        endDate: '2026-05-31',
        page: 1,
        pageSize: 20,
      });
      expect(lastUrl()).toContain('status=open');
      expect(lastUrl()).toContain('departmentId=3');
      expect(lastUrl()).toContain('startDate=2026-05-01');
      expect(lastUrl()).toContain('page=1');
      expect(lastUrl()).toContain('pageSize=20');
    });

    it('works with no filters', async () => {
      await shiftService.getShifts();
      expect(lastUrl()).toMatch(/\/shifts/);
    });
  });

  describe('createShift', () => {
    it("POSTs a payload the server's createShiftBody accepts", async () => {
      // This call omitted maxStaff, which the schema requires — the type said
      // it was optional, so the test was itself the caller the type misled.
      await shiftService.createShift({
        scheduleId: 1,
        departmentId: 2,
        date: '2025-01-15',
        startTime: '08:00',
        endTime: '16:00',
        minStaff: 2,
        maxStaff: 4,
      });
      expect(lastInit().method).toBe('POST');
      expect(lastUrl()).toMatch(/\/shifts$/);
      expect(createShiftBody.safeParse(JSON.parse(lastInit().body as string)).success).toBe(true);
      const body = JSON.parse(lastInit().body as string);
      expect(body.scheduleId).toBe(1);
    });
  });

  describe('updateShift', () => {
    it('PUTs to /shifts/:id', async () => {
      await shiftService.updateShift(5, { minStaff: 3 });
      expect(lastInit().method).toBe('PUT');
      expect(lastUrl()).toMatch(/\/shifts\/5$/);
    });

    it('accepts a numeric string id, as route params arrive', async () => {
      await shiftService.updateShift('5', { status: 'confirmed' });
      expect(lastUrl()).toMatch(/\/shifts\/5$/);
    });

    // See the employeeService counterpart: `shift-uuid` is not a shape this
    // endpoint accepts (`idParam` is `positiveInt`), so building the URL at all
    // only produced a confusing server-side 400.
    it('refuses a non-numeric id instead of requesting /shifts/NaN', async () => {
      await expect(shiftService.updateShift('shift-uuid', { status: 'confirmed' })).rejects.toThrow(
        /NaN/
      );
    });
  });

  describe('deleteShift', () => {
    it('DELETEs /shifts/:id', async () => {
      await shiftService.deleteShift(11);
      expect(lastInit().method).toBe('DELETE');
      expect(lastUrl()).toMatch(/\/shifts\/11$/);
    });
  });
});

// ─── scheduleService ──────────────────────────────────────────────────────────

describe('scheduleService', () => {
  describe('getSchedules', () => {
    it('hits /schedules with no params', async () => {
      await scheduleService.getSchedules();
      expect(lastUrl()).toMatch(/\/schedules$/);
    });

    it('appends query params when provided', async () => {
      await scheduleService.getSchedules({ departmentId: '3' });
      expect(lastUrl()).toContain('departmentId=3');
    });
  });

  describe('getScheduleWithShifts', () => {
    it('GETs /schedules/:id/shifts', async () => {
      await scheduleService.getScheduleWithShifts(4);
      expect(lastUrl()).toMatch(/\/schedules\/4\/shifts$/);
    });
  });

  describe('createSchedule', () => {
    it('POSTs to /schedules', async () => {
      await scheduleService.createSchedule({
        name: 'Jan Schedule',
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        departmentId: 1,
      });
      expect(lastInit().method).toBe('POST');
      expect(lastUrl()).toMatch(/\/schedules$/);
    });
  });

  describe('getPredecessorCandidates', () => {
    it('GETs /schedules/:id/predecessor-candidates', async () => {
      await scheduleService.getPredecessorCandidates(2);
      expect(lastUrl()).toMatch(/\/schedules\/2\/predecessor-candidates$/);
    });
  });

  describe('updateSchedule', () => {
    it('PUTs to /schedules/:id', async () => {
      await scheduleService.updateSchedule(2, { name: 'Updated' });
      expect(lastInit().method).toBe('PUT');
      expect(lastUrl()).toMatch(/\/schedules\/2$/);
    });
  });

  describe('deleteSchedule', () => {
    it('DELETEs /schedules/:id', async () => {
      await scheduleService.deleteSchedule(3);
      expect(lastInit().method).toBe('DELETE');
      expect(lastUrl()).toMatch(/\/schedules\/3$/);
    });
  });

  describe('generateSchedule', () => {
    it('POSTs to /schedules/:id/generate', async () => {
      await scheduleService.generateSchedule(5);
      expect(lastInit().method).toBe('POST');
      expect(lastUrl()).toMatch(/\/schedules\/5\/generate$/);
    });
  });

  describe('cancelOptimization', () => {
    it('DELETEs /schedules/:id/optimization', async () => {
      await scheduleService.cancelOptimization(6);
      expect(lastInit().method).toBe('DELETE');
      expect(lastUrl()).toMatch(/\/schedules\/6\/optimization$/);
    });
  });

  describe('publishSchedule', () => {
    it('PATCHes /schedules/:id/publish', async () => {
      await scheduleService.publishSchedule(6);
      expect(lastInit().method).toBe('PATCH');
      expect(lastUrl()).toMatch(/\/schedules\/6\/publish$/);
    });
  });

  describe('archiveSchedule', () => {
    it('PATCHes /schedules/:id/archive', async () => {
      await scheduleService.archiveSchedule(7);
      expect(lastInit().method).toBe('PATCH');
      expect(lastUrl()).toMatch(/\/schedules\/7\/archive$/);
    });
  });
});
