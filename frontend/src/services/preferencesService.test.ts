/**
 * Unit tests for preferencesService.
 *
 * @author Luca Ostinelli
 */

import { ApiError } from './apiUtils';
import {
  getMyShiftPreferences,
  getMyWorkingTimeLimits,
  getPersonLimits,
  savePersonLimits,
  updateMyPreferences,
  updateMyShiftPreferences,
} from './preferencesService';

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
  global.fetch = jest.fn().mockImplementation(async () => okJson({ success: true, data: {} })) as jest.Mock;
  localStorage.clear();
  localStorage.setItem('token', 'jwt-token');
});

afterEach(() => jest.resetAllMocks());

const fetchMock = () => global.fetch as jest.Mock;

describe('getMyWorkingTimeLimits', () => {
  it('GETs /preferences/me/limits', async () => {
    await getMyWorkingTimeLimits();
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/preferences\/me\/limits$/);
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('propagates ApiError on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(errJson(401, 'UNAUTHORIZED', 'no session'));
    await expect(getMyWorkingTimeLimits()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('updateMyPreferences', () => {
  it('PUTs the input to /preferences/me', async () => {
    const input = { notes: 'mornings please' };
    await updateMyPreferences(input);
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/preferences\/me$/);
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual(input);
  });

  it('propagates ApiError on a validation failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(errJson(400, 'VALIDATION_ERROR', 'bad input'));
    await expect(updateMyPreferences({} as never)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('the limits of a person', () => {
  it('are read and saved under the id of the person', async () => {
    await getPersonLimits(9);
    expect(fetchMock().mock.calls[0][0]).toMatch(/\/preferences\/9$/);

    await savePersonLimits(9, { maxHoursPerWeek: 24 });
    const [url, init] = fetchMock().mock.calls[1];
    expect(url).toMatch(/\/preferences\/9$/);
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ maxHoursPerWeek: 24 });
  });
});

describe('shift preferences', () => {
  it('GETs and PUTs /preferences/me/shifts', async () => {
    const body = { preferences: [{ weekday: 1, timeOfDay: 'morning', wish: 'preferred' }] } as const;
    await getMyShiftPreferences();
    global.fetch = jest.fn().mockResolvedValue(okJson({ success: true, data: body }));
    await updateMyShiftPreferences({ preferences: [...body.preferences] });
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/preferences\/me\/shifts$/);
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual(body);
  });
});
