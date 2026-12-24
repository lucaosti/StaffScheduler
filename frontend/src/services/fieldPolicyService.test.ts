/**
 * Unit tests for fieldPolicyService.
 *
 * @author Luca Ostinelli
 */

import { ApiError } from './apiUtils';
import { listFieldPolicies, saveFieldPolicy, deleteFieldPolicy } from './fieldPolicyService';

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
  global.fetch = jest.fn().mockResolvedValue(
    okJson({ success: true, data: { policies: [], governableCoreFields: [] } })
  ) as jest.Mock;
  localStorage.clear();
  localStorage.setItem('token', 'jwt-token');
});

afterEach(() => jest.resetAllMocks());

const fetchMock = () => global.fetch as jest.Mock;

describe('listFieldPolicies', () => {
  it('GETs /employee-field-policies without a query', async () => {
    await listFieldPolicies();
    const [url] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/employee-field-policies$/);
  });

  it('propagates ApiError on failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(errJson(403, 'FORBIDDEN', 'no access'));
    await expect(listFieldPolicies()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('saveFieldPolicy', () => {
  it('PUTs the input to /employee-field-policies', async () => {
    const input = {
      fieldKey: 'phone',
      isRequired: false,
      visiblePermission: null,
      editPermission: null,
      minLength: null,
      maxLength: null,
      minValue: null,
      maxValue: null,
      pattern: null,
      allowedValues: null,
      helpText: null,
    };
    await saveFieldPolicy(input);
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/employee-field-policies$/);
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual(input);
  });
});

describe('deleteFieldPolicy', () => {
  it('DELETEs with fieldKey as a query param', async () => {
    await deleteFieldPolicy('phone');
    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toMatch(/\/employee-field-policies\?/);
    expect(url).toContain('fieldKey=phone');
    expect(init?.method).toBe('DELETE');
  });
});
