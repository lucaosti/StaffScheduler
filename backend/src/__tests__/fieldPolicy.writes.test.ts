/**
 * Field policies on every write of a person.
 *
 * The check sits in the services, so these cases call them directly: whichever
 * route leads there, a refusal comes before the first write.
 *
 * The create/update asymmetry earns its place. A field absent from an update is
 * not being cleared, so requiring it there would make every partial update of
 * an incomplete record impossible, and that is the record most in need of one.
 *
 * @author Luca Ostinelli
 */

import { BulkImportService } from '../services/BulkImportService';
import { EmployeeFieldPolicyService, FieldPolicy } from '../services/EmployeeFieldPolicyService';
import { UserDirectoryService } from '../services/UserDirectoryService';
import { UserService } from '../services/UserService';
import type { UpdateUserRequest } from '../types';
import { ADMIN_ACTOR } from './helpers/permissions';

const policy = (over: Partial<FieldPolicy> = {}): FieldPolicy => ({
  fieldKey: 'phone',
  isRequired: true,
  editPermission: null,
  minLength: null,
  maxLength: null,
  minValue: null,
  maxValue: null,
  pattern: null,
  allowedValues: null,
  helpText: null,
  ...over,
});

const inForce = (...policies: FieldPolicy[]) =>
  jest.spyOn(EmployeeFieldPolicyService.prototype, 'list').mockResolvedValue(policies);

const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  const getConnection = jest.fn().mockResolvedValue(conn);
  return { pool: { execute, getConnection } as never, execute, getConnection, conn };
};

const refusal = (message: RegExp) =>
  expect.objectContaining({ status: 400, code: 'FIELD_POLICY_VIOLATION', message: expect.stringMatching(message) });

/** Someone who writes people but holds no `settings.manage`. */
const manager = { id: 5, permissions: ['employee.manage', 'user.manage'] };
const person = { email: 'anna.rossi@example.com', firstName: 'Anna', lastName: 'Rossi', orgUnitId: 4 };

describe('creating an account', () => {
  it('is refused before anything is written when a required field is missing', async () => {
    inForce(policy());
    const { pool, getConnection } = makePool();
    await expect(new UserService(pool).createUser(person, manager)).rejects.toEqual(refusal(/phone is required/));
    expect(getConnection).not.toHaveBeenCalled();
  });

  it('does not wait for a custom field, which the body cannot carry', async () => {
    inForce(policy({ fieldKey: 'custom:badge' }));
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 1 }], null]);
    await expect(new UserService(pool).createUser(person, manager)).rejects.toThrow(/already exists/);
  });

  it('asks nothing of an account that SSO creates', async () => {
    const list = inForce(policy());
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 1 }], null]);
    await expect(new UserService(pool).createUser(person)).rejects.toThrow(/already exists/);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('updating an account', () => {
  const update = (stored: Record<string, unknown>, change: UpdateUserRequest) => {
    const { pool, execute, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ hourlyRate: null, ...stored }], null]).mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute
      .mockResolvedValueOnce([[{ id: 9, email: 'a@x.com', first_name: 'A', last_name: 'B', is_active: 1 }], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[], null]);
    return { conn, done: new UserService(pool).updateUser(9, change, manager) };
  };

  it('does not require a field the update does not mention', async () => {
    inForce(policy());
    const { done, conn } = update({ phone: null }, { position: 'Nurse' });
    await done;
    expect(conn.commit).toHaveBeenCalled();
  });

  it('refuses to clear a required field', async () => {
    inForce(policy());
    const { done, conn } = update({ phone: '+39 02' }, { phone: null });
    await expect(done).rejects.toEqual(refusal(/phone is required/));
    expect(conn.execute).toHaveBeenCalledTimes(1);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('asks for the edit permission only when the value changes', async () => {
    inForce(policy({ fieldKey: 'hourlyRate', editPermission: 'settings.manage' }));
    // The driver hands a DECIMAL back as text.
    const same = update({ hourlyRate: '20.00' }, { position: 'Nurse', hourlyRate: 20 });
    await same.done;
    expect(same.conn.commit).toHaveBeenCalled();

    const changed = update({ hourlyRate: '20.00' }, { position: 'Nurse', hourlyRate: 21 });
    await expect(changed.done).rejects.toEqual(refusal(/not allowed to change hourlyRate/));
    expect(changed.conn.execute).toHaveBeenCalledTimes(1);
  });
});

describe('importing people', () => {
  it('reports every refused row of a CSV file and writes none', async () => {
    inForce(policy());
    const { pool, getConnection } = makePool();
    const csv = 'email,firstName,lastName,role,phone\na@x.com,A,A,Employee,\nb@x.com,B,B,Employee,+39\nc@x.com,C,C,Employee,\n';
    const out = await new BulkImportService(pool).importEmployees(csv, 4, 'pw', ADMIN_ACTOR);
    expect(out).toEqual({
      inserted: 0,
      code: 'FIELD_POLICY_VIOLATION',
      errors: [
        { row: 2, message: 'phone — phone is required' },
        { row: 4, message: 'phone — phone is required' },
      ],
    });
    expect(getConnection).not.toHaveBeenCalled();
  });

  const card = 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Bruno Demo\r\nEMAIL:b@x.com\r\nTEL:+39\r\nX-BADGE:A1\r\nEND:VCARD\r\n';

  it('skips the refused cards of a vCard file, and the preview says so', async () => {
    inForce(policy(), policy({ fieldKey: 'custom:Badge', pattern: '^B' }));
    const { pool, execute, conn } = makePool();
    const directory = new UserDirectoryService(pool);
    const reason = 'badge — badge does not match the required format';

    execute.mockResolvedValueOnce([[], null]);
    expect((await directory.previewImportVcf(card, ADMIN_ACTOR)).rows).toEqual([
      { email: 'b@x.com', name: 'Bruno Demo', outcome: 'skip', reason },
    ]);

    const out = await directory.importVcf(card, { orgUnitId: 4, defaultPasswordHash: 'h', createdBy: 1, actor: ADMIN_ACTOR });
    expect(out).toMatchObject({ inserted: 0, skipped: [{ email: 'b@x.com', reason }] });
    expect(conn.execute).not.toHaveBeenCalled();
  });
});

describe('writing a custom field', () => {
  const actor = { ...ADMIN_ACTOR, ...manager };
  const directory = (...stored: Array<{ field_key: string; field_value: string; is_public: number }>) => {
    const { pool, execute, getConnection, conn } = makePool();
    execute.mockResolvedValueOnce([stored, null]).mockResolvedValue([{ affectedRows: 1 }, null]);
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);
    return { service: new UserDirectoryService(pool), execute, getConnection, conn };
  };
  const badge = { field_key: 'badge', field_value: 'B1', is_public: 1 };
  const sent = { key: 'badge', value: 'B1', isPublic: true };

  it('follows the rule of its key, whatever the case', async () => {
    inForce(policy({ fieldKey: 'custom:badge', pattern: '^B' }));
    const { service, getConnection } = directory();
    await expect(service.setFields(9, [{ key: 'Badge', value: 'A1', isPublic: true }], actor)).rejects.toEqual(refusal(/badge/));
    expect(getConnection).not.toHaveBeenCalled();
  });

  it('asks for the edit permission when the value or its visibility changes', async () => {
    inForce(policy({ fieldKey: 'custom:badge', editPermission: 'settings.manage' }));
    const same = directory(badge);
    await same.service.setFields(9, [sent, { key: 'locker', value: '4', isPublic: false }], actor);
    expect(same.conn.commit).toHaveBeenCalled();

    await expect(directory(badge).service.setFields(9, [{ ...sent, value: 'B2' }], actor)).rejects.toEqual(refusal(/not allowed/));
    await expect(
      directory(badge).service.setFields(9, [{ ...sent, isPublic: false }], actor)
    ).rejects.toEqual(refusal(/not allowed/));
  });

  it('takes a private field sent back as it is for no change, and one made public for a change', async () => {
    inForce(policy({ fieldKey: 'custom:badge', editPermission: 'settings.manage' }));
    const hidden = { ...badge, is_public: 0 };
    const same = directory(hidden);
    await same.service.setFields(9, [{ ...sent, isPublic: false }], actor);
    expect(same.conn.commit).toHaveBeenCalled();
    await expect(directory(hidden).service.setFields(9, [sent], actor)).rejects.toEqual(refusal(/not allowed/));
  });

  it('cannot be removed when it is required', async () => {
    inForce(policy({ fieldKey: 'custom:badge' }));
    const { service, execute } = directory(badge);
    await expect(service.removeField(9, 'badge', actor)).rejects.toEqual(refusal(/badge is required/));
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
