/**
 * Unit tests for attendanceService.
 *
 * @author Luca Ostinelli
 */

import { ApiError } from './apiUtils';
import {
  clockIn,
  clockOut,
  getAttendanceRecords,
  approveAttendance,
  rejectAttendance,
  addAttendance,
  correctAttendance,
  punchKiosk,
  getCostEstimate,
  getTimesheet,
  getClosedPeriods,
  closePeriod,
  reopenPeriod,
} from './attendanceService';

const okJson = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const errJson = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ success: false, error: { code, message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(() => {
  global.fetch = jest.fn(async () => okJson({ success: true, data: [] })) as jest.Mock;
  localStorage.clear();
  localStorage.setItem('token', 'jwt-token');
});

afterEach(() => jest.resetAllMocks());

const fetchMock = () => global.fetch as jest.Mock;

describe('clockIn', () => {
  it('POSTs notes and coordinates to /attendance/clock-in', async () => {
    await clockIn('running late', { latitude: 45.1, longitude: 9.2 });
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/clock-in$/);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      notes: 'running late',
      latitude: 45.1,
      longitude: 9.2,
    });
  });

  it('propagates ApiError on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(errJson(409, 'ALREADY_CLOCKED_IN', 'already in'));
    await expect(clockIn()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('clockOut', () => {
  it('POSTs to /attendance/:id/clock-out', async () => {
    await clockOut(3, 'done');
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/3\/clock-out$/);
    expect(init?.method).toBe('POST');
  });
});

describe('getAttendanceRecords', () => {
  it('GETs /attendance with filters', async () => {
    await getAttendanceRecords({ status: 'confirmed' } as never);
    const [url] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\?/);
    expect(url).toContain('status=confirmed');
  });

  it('defaults to no filters', async () => {
    await getAttendanceRecords();
    const [url] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance/);
  });
});

describe('approveAttendance / rejectAttendance / correctAttendance', () => {
  it('POSTs to /attendance/:id/approve', async () => {
    await approveAttendance(9, 'looks right');
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/9\/approve$/);
    expect(init?.method).toBe('POST');
  });

  it('POSTs the new times and the reason to /attendance/:id/correct', async () => {
    const correction = { clockIn: '2026-07-10T08:00:00Z', clockOut: '2026-07-10T16:00:00Z', reason: 'Forgot' };
    await correctAttendance(9, correction);
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/9\/correct$/);
    expect(JSON.parse(String(init?.body))).toEqual(correction);
  });

  it('POSTs the record of a person to /attendance', async () => {
    const record = { userId: 3, clockIn: '2026-07-10T08:00:00Z', clockOut: '2026-07-10T16:00:00Z', reason: 'Forgot' };
    await addAttendance(record);
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance$/);
    expect(JSON.parse(String(init?.body))).toEqual(record);
  });

  it('POSTs to /attendance/:id/reject', async () => {
    await rejectAttendance(9, 'wrong time');
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/9\/reject$/);
    expect(init?.method).toBe('POST');
  });
});

describe('punchKiosk', () => {
  it('POSTs with the kiosk token header, not an Authorization header', async () => {
    await punchKiosk('kiosk-tok', 'EMP-1');
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/kiosk\/punch$/);
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-Kiosk-Token']).toBe('kiosk-tok');
    expect(headers['Authorization']).toBeUndefined();
    expect(JSON.parse(String(init?.body))).toEqual({ employeeId: 'EMP-1' });
  });

  it('says that the server cannot be reached', async () => {
    global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(punchKiosk('kiosk-tok', 'EMP-1')).rejects.toThrow('The server cannot be reached.');
  });

  it('propagates ApiError on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(errJson(401, 'INVALID_KIOSK_TOKEN', 'bad token'));
    await expect(punchKiosk('bad', 'EMP-1')).rejects.toBeInstanceOf(ApiError);
  });
});

describe('getCostEstimate', () => {
  it('GETs /attendance/cost-estimate with the given params', async () => {
    await getCostEstimate({ startDate: '2026-01-01', endDate: '2026-01-31' } as never);
    const [url] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/attendance\/cost-estimate\?/);
    expect(url).toContain('startDate=2026-01-01');
  });
});

describe('timesheets and periods', () => {
  const period = { orgUnitId: 3, startDate: '2026-07-01', endDate: '2026-07-31' };

  it('GETs the hours of a unit in a range', async () => {
    await getTimesheet(period);
    expect(fetchMock().mock.calls[0][0]).toContain('/attendance/timesheet?orgUnitId=3&startDate=2026-07-01&endDate=2026-07-31');
  });

  it('lists, closes and reopens periods', async () => {
    await getClosedPeriods();
    await closePeriod(period);
    await reopenPeriod(5);
    expect(fetchMock().mock.calls.map(([url, init]) => [String(url).replace(/^.*\/attendance/, ''), init?.method])).toEqual([
      ['/periods', 'GET'],
      ['/periods', 'POST'],
      ['/periods/5', 'DELETE'],
    ]);
  });
});
