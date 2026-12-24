/**
 * Unit tests for moduleService.
 *
 * @author Luca Ostinelli
 */

import { ApiError } from './apiUtils';
import { listEnabledModules, listModules, setModuleEnabled } from './moduleService';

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
  global.fetch = jest.fn().mockResolvedValue(okJson({ success: true, data: [] })) as jest.Mock;
  localStorage.clear();
  localStorage.setItem('token', 'jwt-token');
});

afterEach(() => jest.resetAllMocks());

const fetchMock = () => global.fetch as jest.Mock;

describe('listModules', () => {
  it('GETs /modules', async () => {
    await listModules();
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/modules$/);
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('propagates ApiError on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(errJson(500, 'INTERNAL_ERROR', 'boom'));
    await expect(listModules()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('listEnabledModules', () => {
  it('GETs /modules/enabled', async () => {
    await listEnabledModules();
    expect(fetchMock().mock.calls[0][0]).toMatch(/\/modules\/enabled$/);
  });
});

describe('setModuleEnabled', () => {
  it('PUTs isEnabled and justification to /modules/:code', async () => {
    await setModuleEnabled('attendance', true, 'rollout');
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/modules\/attendance$/);
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ isEnabled: true, justification: 'rollout' });
  });

  it('sends null justification when none is given', async () => {
    await setModuleEnabled('attendance', false);
    const [, init] = fetchMock().mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({ isEnabled: false, justification: null });
  });
});
