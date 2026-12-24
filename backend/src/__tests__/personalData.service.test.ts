/**
 * PersonalDataService: what an erasure refuses, and what an export leaves out.
 * What both do to the real tables is proven in integration/api.integration.test.ts.
 *
 * @author Luca Ostinelli
 */

import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { invalidateAuthContext } from '../services/cacheStore';
import { PersonalDataService } from '../services/PersonalDataService';
import { PersonHistoryService } from '../services/PersonHistoryService';

jest.mock('../services/cacheStore', () => ({ invalidateAuthContext: jest.fn() }));

const ADA = { email: 'ada@example.com', first_name: 'Ada', last_name: 'Lovelace', erased_at: null };

const setup = ({ person = ADA as object | null, admins = [1, 2] } = {}) => {
  const statements: string[] = [];
  const execute = jest.fn(async (sql: string, _params?: unknown[]) => {
    statements.push(sql.replace(/\s+/g, ' ').trim());
    if (/FROM user_roles ur JOIN roles r .* FOR UPDATE/s.test(sql)) return [admins.map((user_id) => ({ user_id })), null];
    if (/FROM users WHERE id/.test(sql)) return [person ? [person] : [], null];
    return [[], null];
  });
  const conn = {
    execute,
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
  };
  const service = new PersonalDataService({ execute, getConnection: async () => conn } as never);
  return { service, conn, execute, statements };
};

beforeEach(() => jest.clearAllMocks());

describe('erase', () => {
  it('anonymizes the account, audits it without the name, then drops the cached session', async () => {
    const { service, conn, execute } = setup();
    await service.erase(7, 'Ada Lovelace', 1);

    const update = execute.mock.calls.find(([sql]) => sql.includes("first_name = 'Erased'"))!;
    expect(update[1]).toEqual(['erased-7@erased.invalid', expect.any(String), 'person 7', 7]);
    const audit = execute.mock.calls.find(([sql]) => sql.includes('INSERT INTO audit_logs'))!;
    expect(audit[1]).toEqual(expect.arrayContaining([1, 'user.erase', 7]));
    expect(JSON.stringify(audit[1])).not.toMatch(/Ada|Lovelace/);
    expect(conn.commit).toHaveBeenCalled();
    expect(invalidateAuthContext).toHaveBeenCalledWith(7);
  });

  it.each([
    ['a missing person', { person: null }, 'Ada Lovelace', NotFoundError],
    ['a person already erased', { person: { ...ADA, erased_at: new Date() } }, 'Ada Lovelace', ConflictError],
    ['another name', {}, 'Ada Byron', ValidationError],
    ['the last administrator', { admins: [7] }, 'Ada Lovelace', ConflictError],
  ])('refuses %s and writes nothing', async (_what, state, name, error) => {
    const { service, conn, statements } = setup(state);
    await expect(service.erase(7, name, 1)).rejects.toBeInstanceOf(error);
    expect(statements.filter((sql) => !sql.startsWith('SELECT'))).toEqual([]);
    expect(conn.rollback).toHaveBeenCalled();
    expect(invalidateAuthContext).not.toHaveBeenCalled();
  });

  it('erases an administrator while another one remains, or anyone when there is none', async () => {
    await expect(setup({ admins: [7, 1] }).service.erase(7, 'Ada Lovelace', 1)).resolves.toBeUndefined();
    await expect(setup({ admins: [] }).service.erase(7, 'Ada Lovelace', 1)).resolves.toBeUndefined();
  });
});

describe('export', () => {
  it('gathers every section with the history and audits the export', async () => {
    const history = { userId: 7 };
    const getSnapshot = jest.spyOn(PersonHistoryService.prototype, 'getSnapshot').mockResolvedValue(history as never);
    const { service, execute } = setup({
      person: { id: 7, email: 'ada@example.com', exportedAt: 'now', asOf: '2026-12-24 10:00:00' },
    });

    const data = await service.export(7, 1);

    expect(data).toMatchObject({ exportedAt: 'now', account: { id: 7, email: 'ada@example.com' }, history, attendance: [], timeOff: [] });
    expect(data.account).not.toHaveProperty('asOf');
    expect(getSnapshot).toHaveBeenCalledWith(7, '2026-12-24 10:00:00');
    expect(execute.mock.calls.find(([sql]) => sql.includes('INSERT INTO audit_logs'))![1]).toEqual(
      expect.arrayContaining([1, 'user.export', 7])
    );
  });

  it('reads no secret', async () => {
    jest.spyOn(PersonHistoryService.prototype, 'getSnapshot').mockResolvedValue({} as never);
    const { service, statements } = setup();
    await service.export(7, 1);
    expect(statements.filter((sql) => /password_hash|token_hash|secret_data|recovery_codes|\btoken\b|SELECT \*/.test(sql))).toEqual([]);
  });

  it('answers 404 for a missing person', async () => {
    await expect(setup({ person: null }).service.export(7, 1)).rejects.toBeInstanceOf(NotFoundError);
  });
});
