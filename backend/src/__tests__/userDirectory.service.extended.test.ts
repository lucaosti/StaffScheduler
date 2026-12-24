/**
 * Extended UserDirectoryService tests — covers:
 *   - `removeField`: returns true on deletion, false when key not found.
 *   - `importVcf` with X-prefixed custom fields: they are stored as user_custom_fields rows.
 *   - `importVcf` DB error: skips the card without the text of the driver.
 */

import { UserDirectoryService } from '../services/UserDirectoryService';
import { ADMIN_ACTOR } from './helpers/permissions';

const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  return {
    pool: { execute, query: jest.fn().mockResolvedValue([[], null]), getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn,
  };
};

describe('UserDirectoryService.removeField', () => {
  it('returns true when a matching row is deleted', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);

    const service = new UserDirectoryService(pool);
    expect(await service.removeField(7, 'birthday', ADMIN_ACTOR)).toBe(true);
    expect(execute.mock.calls[0][0]).toMatch(/DELETE FROM user_custom_fields/);
  });

  it('returns false when no matching row exists', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]);

    const service = new UserDirectoryService(pool);
    expect(await service.removeField(7, 'nonexistent', ADMIN_ACTOR)).toBe(false);
  });
});

describe('UserDirectoryService.importVcf — custom X- fields are persisted', () => {
  it('stores X- properties (except X-EMPLOYEE-ID and X-ROLE) as custom fields', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    conn.execute.mockResolvedValueOnce([{ insertId: 5 }, null]);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);

    const vcf =
      'BEGIN:VCARD\r\n' +
      'VERSION:4.0\r\n' +
      'FN:Test User\r\n' +
      'EMAIL:test@example.com\r\n' +
      'X-DEPARTMENT:Engineering\r\n' +
      'END:VCARD\r\n';

    const service = new UserDirectoryService(pool);
    const out = await service.importVcf(vcf, { orgUnitId: 4, defaultPasswordHash: 'hash', createdBy: 1, actor: ADMIN_ACTOR });

    expect(out.inserted).toBe(1);
    expect(out.skipped).toEqual([]);
    expect(conn.execute).toHaveBeenCalledTimes(5);
    const cfCall = conn.execute.mock.calls[3];
    expect(cfCall[0]).toMatch(/INSERT INTO user_custom_fields/);
    expect(cfCall[1]).toContain('department');
    expect(cfCall[1]).toContain('Engineering');
  });

  it('skips X-EMPLOYEE-ID and X-ROLE custom-field storage but assigns the role by name', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 1 }], null]);          // role id by name
    conn.execute.mockResolvedValueOnce([[], null]);            // duplicate-email check
    conn.execute.mockResolvedValueOnce([{ insertId: 6 }, null]); // INSERT user
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]); // INSERT IGNORE user_roles

    const vcf =
      'BEGIN:VCARD\r\n' +
      'VERSION:4.0\r\n' +
      'FN:Alice Admin\r\n' +
      'EMAIL:alice@example.com\r\n' +
      'X-EMPLOYEE-ID:E-999\r\n' +
      'X-ROLE:Administrator\r\n' +
      'END:VCARD\r\n';

    const service = new UserDirectoryService(pool);
    const out = await service.importVcf(vcf, { orgUnitId: 4, defaultPasswordHash: 'hash', createdBy: 1, actor: ADMIN_ACTOR });

    expect(out.inserted).toBe(1);
    // 4 calls: duplicate check, INSERT user, INSERT IGNORE user_roles, INSERT user_org_units
    expect(conn.execute).toHaveBeenCalledTimes(4);
    expect(conn.execute.mock.calls[2]).toEqual([expect.stringContaining('INSERT IGNORE INTO user_roles'), [6, 1]]);
    // No custom_fields INSERT should have been called (X-ROLE and X-EMPLOYEE-ID are reserved).
    expect(conn.execute.mock.calls.some((c: any[]) =>
      typeof c[0] === 'string' && c[0].includes('user_custom_fields')
    )).toBe(false);
  });
});

describe('UserDirectoryService.importVcf — DB error handling', () => {
  it('skips the card without repeating the text of the driver', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    conn.execute.mockRejectedValueOnce(new Error('deadlock detected'));

    const vcf =
      'BEGIN:VCARD\r\n' +
      'VERSION:4.0\r\n' +
      'FN:Broken User\r\n' +
      'EMAIL:broken@example.com\r\n' +
      'END:VCARD\r\n';

    const service = new UserDirectoryService(pool);
    const out = await service.importVcf(vcf, { orgUnitId: 4, defaultPasswordHash: 'hash', createdBy: 1, actor: ADMIN_ACTOR });

    expect(out.inserted).toBe(0);
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0]).toMatchObject({
      email: 'broken@example.com',
      reason: 'An internal error occurred',
    });
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('names the rule a card violates in the database', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null])
      .mockRejectedValueOnce(Object.assign(new Error("Duplicate entry 'E-1' for key 'users.employee_id'"), { code: 'ER_DUP_ENTRY' }));
    const out = await new UserDirectoryService(pool).importVcf(
      'BEGIN:VCARD\r\nFN:Second Holder\r\nEMAIL:second@example.com\r\nX-EMPLOYEE-ID:E-1\r\nEND:VCARD\r\n',
      { orgUnitId: 4, defaultPasswordHash: 'hash', createdBy: 1, actor: ADMIN_ACTOR }
    );
    expect(out.skipped).toEqual([{ email: 'second@example.com', reason: 'A record with the same values already exists' }]);
  });
});

