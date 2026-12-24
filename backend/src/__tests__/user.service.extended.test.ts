/**
 * Extended UserService coverage targeting:
 *   - createUser (deps + skills branches, refresh failure)
 *   - getUserByEmail (null + delegated lookup + error)
 *   - getAllUsers filters
 *   - updateUser (each branch incl. duplicate email)
 *   - deleteUser
 *   - updateUserSkills (transactional rollback)
 *   - verifyPassword + validatePassword paths (incl. inactive, mismatch, error)
 *   - getUsersByDepartment / getUsersByRole forwarding
 *   - getUserStatistics
 *
 * @author Luca Ostinelli
 */

import bcrypt from 'bcrypt';
import { PasswordTokenService } from '../services/PasswordTokenService';
import { UserService } from '../services/UserService';
import { invalidateAuthContext } from '../services/cacheStore';

jest.mock('bcrypt');
jest.mock('../services/cacheStore', () => ({ invalidateAuthContext: jest.fn() }));

const mockCancelFutureAssignments = jest.fn();
jest.mock('../services/futureShifts', () => ({
  cancelFutureAssignments: (...args: unknown[]) => mockCancelFutureAssignments(...args),
  countFutureShifts: async (_pool: unknown, id: number) => (id === 7 ? 3 : 0),
}));
const mockTakeOffCall = jest.fn();
jest.mock('../services/OnCallService', () => ({
  OnCallService: class {
    takeOffForEndedAccount = (...args: unknown[]) => mockTakeOffCall(...args);
    countDutiesAhead = async (id: number) => (id === 7 ? 2 : 0);
  },
}));

type Tuple = [unknown, unknown];

const userRow = {
  id: 1,
  email: 'a@b',
  first_name: 'A',
  last_name: 'B',
  role: 'employee',
  employee_id: 'E',
  phone: null,
  is_active: 1,
  last_login: null,
  created_at: 't',
  updated_at: 't',
};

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
    pool: { execute, getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn,
  };
};

describe('UserService.createUser', () => {
  beforeEach(() => {
    (bcrypt.hash as jest.Mock).mockResolvedValue('hashed');
  });

  it('rejects duplicate email', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 9 }], null]);
    const svc = new UserService(pool);
    await expect(
      svc.createUser({
        email: 'a@b',
        password: 'p',
        firstName: 'A',
        lastName: 'B',
        role: 'employee',
      } as never)
    ).rejects.toThrow(/Email already exists/);
  });

  it('inserts with departments + skills and returns the user', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // existing email
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // INSERT user
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // dept
      .mockResolvedValueOnce([[{ org_unit_id: 4 }], null]) // the department's org unit
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // unit membership
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // skill
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple) // getUserById select
      .mockResolvedValueOnce([[], null] as Tuple) // dept rows
      .mockResolvedValueOnce([[], null] as Tuple); // skill rows
    const svc = new UserService(pool);
    const out = await svc.createUser({
      email: 'a@b',
      password: 'p',
      firstName: 'A',
      lastName: 'B',
      role: 'employee',
      phone: '1',
      employeeId: 'E',
      departmentIds: [1],
      skillIds: [1],
    } as never);
    expect(out.id).toBe(1);
  });

  it('throws when post-insert fetch is empty', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([{ insertId: 1 }, null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new UserService(pool);
    await expect(
      svc.createUser({ email: 'a@b', password: 'p', firstName: 'A', lastName: 'B', orgUnitId: 4 })
    ).rejects.toThrow(/Failed to retrieve created user/);
  });
});

describe('UserService.getUserById / getUserByEmail', () => {
  it('getUserById returns null when missing and bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    expect(await svc.getUserById(1)).toBeNull();
    await expect(svc.getUserById(1)).rejects.toThrow(/boom/);
  });

  it('getUserByEmail returns null + delegates when found + bubbles', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 1 }], null] as Tuple)
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    expect(await svc.getUserByEmail('a@b')).toBeNull();
    expect((await svc.getUserByEmail('a@b'))?.id).toBe(1);
    await expect(svc.getUserByEmail('a@b')).rejects.toThrow(/boom/);
  });
});

describe('UserService.getAllUsers filters', () => {
  it('layers all filters and bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    const out = await svc.getAllUsers({
      roleId: 1, departmentId: 3,
      isActive: false,
      search: 'foo',
    });
    expect(out.length).toBe(1);
    await expect(svc.getAllUsers({ roleId: 1 })).rejects.toThrow(/boom/);
  });
});

describe('UserService.updateUser', () => {
  beforeEach(() => {
    (bcrypt.hash as jest.Mock).mockResolvedValue('hashed');
  });

  it('throws on duplicate email', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 5 }], null]);
    const svc = new UserService(pool);
    await expect(svc.updateUser(1, { email: 'x@y' } as never)).rejects.toThrow(
      /Email already exists/
    );
  });

  it('persists every field', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // email lookup
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // UPDATE
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new UserService(pool);
    const out = await svc.updateUser(1, {
      email: 'x@y',
      firstName: 'A',
      lastName: 'B',
      role: 'manager',
      employeeId: 'E1',
      phone: '5',
      isActive: false,
    } as never);
    expect(out.id).toBe(1);
  });

  it('skips UPDATE when no fields given', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new UserService(pool);
    const out = await svc.updateUser(1, {});
    expect(out.id).toBe(1);
  });

  it('clears phone, position and hourly rate on null', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await new UserService(pool).updateUser(1, { phone: null, position: null, hourlyRate: null });
    expect(conn.execute.mock.calls[0][1]).toEqual([null, null, null, 1]);
  });

  it('replaces the departments, each once', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValue([{ affectedRows: 2 }, null]);
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await new UserService(pool).updateUser(1, { departmentIds: [2, 3, 2] });
    expect(conn.execute.mock.calls.map(([, params]) => params)).toEqual([[1], [2, 3, 1]]);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('rolls back when a department does not exist', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValue([{ affectedRows: 0 }, null]);
    await expect(new UserService(pool).updateUser(1, { departmentIds: [99] })).rejects.toThrow(/department not found/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('refuses to change an account whose data was erased', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]);
    await expect(new UserService(pool).updateUser(1, { isActive: true })).rejects.toThrow(/was erased/);
    expect(conn.execute.mock.calls[0][0]).toMatch(/erased_at IS NULL/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('throws when post-update fetch is empty', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new UserService(pool);
    await expect(svc.updateUser(1, { firstName: 'X' } as never)).rejects.toThrow(
      /User not found after update/
    );
  });
});

describe('UserService.deleteUser', () => {
  it('soft-deletes and returns true', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const svc = new UserService(pool);
    expect(await svc.deleteUser(1)).toBe(true);
  });

  it('rolls back on error', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    await expect(svc.deleteUser(1)).rejects.toThrow(/boom/);
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('UserService ends sessions on a credential or activation change (#818)', () => {
  const REVOKE_ALL = /UPDATE refresh_tokens SET revoked_at = CURRENT_TIMESTAMP\s+WHERE user_id = \? AND revoked_at IS NULL/;

  beforeEach(() => {
    (bcrypt.hash as jest.Mock).mockResolvedValue('hashed');
    (invalidateAuthContext as jest.Mock).mockClear();
  });

  /** The order the transaction's statements and the cache invalidation happened in. */
  const timeline = (conn: { execute: jest.Mock; commit: jest.Mock }) => {
    const events: string[] = [];
    conn.execute.mockImplementation(async (sql: string) => {
      events.push(REVOKE_ALL.test(sql) ? 'revoke' : 'sql');
      return [{ affectedRows: 1 }, null];
    });
    mockCancelFutureAssignments.mockImplementation(async () => { events.push('free shifts'); return [40]; });
    mockTakeOffCall.mockImplementation(async () => { events.push('off call'); return [6]; });
    conn.commit.mockImplementation(async () => { events.push('commit'); });
    (invalidateAuthContext as jest.Mock).mockImplementation(async () => { events.push('invalidate'); });
    return events;
  };

  const mockFetch = (execute: jest.Mock) =>
    execute
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);

  // The statement before the revocation ends the access tokens (#911).
  it('revokes every refresh token inside the transaction on a deactivation, then drops the cached context', async () => {
    const { pool, conn, execute } = makePool();
    const events = timeline(conn);
    mockFetch(execute);

    await new UserService(pool).updateUser(1, { isActive: false });

    expect(conn.execute.mock.calls.find(([sql]) => REVOKE_ALL.test(sql))?.[1]).toEqual([1]);
    // The duties come first, in the order an assignment locks them; the two statements after the sessions end the calendar feeds and the delegations.
    expect(events).toEqual(['free shifts', 'off call', 'sql', 'sql', 'revoke', 'sql', 'sql', 'commit', 'invalidate']);
  });

  it.each([
    ['a profile edit', { firstName: 'X' }],
    ['a reactivation', { isActive: true }],
  ])('leaves sessions alone on %s, and drops the cached account', async (_label, change) => {
    const { pool, conn, execute } = makePool();
    const events = timeline(conn);
    mockFetch(execute);

    await new UserService(pool).updateUser(1, change as never);

    expect(events).toEqual(['sql', 'commit', 'invalidate']);
  });

  it('revokes every refresh token when the account is deleted', async () => {
    const { pool, conn } = makePool();
    const events = timeline(conn);

    await new UserService(pool).deleteUser(1);

    expect(events).toEqual(['sql', 'free shifts', 'off call', 'sql', 'sql', 'revoke', 'sql', 'sql', 'commit', 'invalidate']);
  });
});

describe('UserService password links', () => {
  const sendLink = jest.fn();
  beforeEach(() => {
    (bcrypt.hash as jest.Mock).mockReset().mockResolvedValue('hashed');
    sendLink.mockReset().mockResolvedValue('https://app.example/set-password#token=t');
    jest.spyOn(PasswordTokenService.prototype, 'sendLink').mockImplementation(sendLink);
  });

  const answerUser = (execute: jest.Mock, row: unknown) =>
    execute
      .mockResolvedValueOnce([row ? [row] : [], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[], null]);

  it('creates an invited account with a password nobody knows, and returns the link', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]).mockResolvedValueOnce([{ insertId: 1 }, null]);
    answerUser(execute, userRow);

    const created = await new UserService(pool).createUser({ email: 'a@b', sendInvitation: true, firstName: 'A', lastName: 'B', orgUnitId: 4 });

    expect((bcrypt.hash as jest.Mock).mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/);
    expect(sendLink).toHaveBeenCalledWith(1, 'invitation', conn);
    expect(created.invitationLink).toBe('https://app.example/set-password#token=t');
  });

  it('creates an account without a password for an identity provider', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]).mockResolvedValueOnce([{ insertId: 1 }, null]);
    answerUser(execute, userRow);

    await new UserService(pool).createUser({ email: 'a@b', firstName: 'A', lastName: 'B', orgUnitId: null });

    expect(conn.execute.mock.calls[1][1][1]).toBeNull();
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(sendLink).not.toHaveBeenCalled();
  });

  it.each([
    ['an invitation until the person has signed in', userRow, 'invitation'],
    ['a reset afterwards', { ...userRow, last_login: '2026-01-01' }, 'reset'],
  ])('sends %s, and records who asked', async (_what, row, purpose) => {
    const { pool, conn, execute } = makePool();
    answerUser(execute, row);
    expect(await new UserService(pool).sendPasswordLink(1, 9)).toBe('https://app.example/set-password#token=t');
    expect(sendLink).toHaveBeenCalledWith(1, purpose, conn);
    const audit = execute.mock.calls.find(([sql]) => /INSERT INTO audit_logs/.test(sql))!;
    expect(audit[1]).toEqual(expect.arrayContaining([9, 'user.password_link']));
  });

  it('refuses a link to a missing account', async () => {
    const { pool, execute } = makePool();
    answerUser(execute, null);
    await expect(new UserService(pool).sendPasswordLink(1, 9)).rejects.toThrow('User not found');
    expect(sendLink).not.toHaveBeenCalled();
  });
});

describe('UserService.updateUserSkills', () => {
  it('replaces skills transactionally and rolls back on error', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const svc = new UserService(pool);
    expect(await svc.updateUserSkills(1, [2])).toBe(true);

    conn.execute.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.updateUserSkills(1, [2])).rejects.toThrow(/boom/);
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('UserService.verifyPassword / validatePassword', () => {
  it('verifyPassword returns false when hash missing or compare false', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[{ password_hash: 'h' }], null] as Tuple);
    (bcrypt.compare as jest.Mock).mockResolvedValueOnce(false);
    const svc = new UserService(pool);
    expect(await svc.verifyPassword(1, 'p')).toBe(false);
    expect(await svc.verifyPassword(1, 'p')).toBe(false);
  });

  it('verifyPassword returns false on DB error (covered by safe fallback)', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    expect(await svc.verifyPassword(1, 'p')).toBe(false);
  });

  it('validatePassword null when user missing or inactive', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new UserService(pool);
    expect(await svc.validatePassword('a@b', 'p')).toBeNull();
  });

  it('validatePassword null when password mismatch', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 1 }], null] as Tuple)
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[{ password_hash: 'h' }], null] as Tuple);
    (bcrypt.compare as jest.Mock).mockResolvedValueOnce(false);
    const svc = new UserService(pool);
    expect(await svc.validatePassword('a@b', 'wrong')).toBeNull();
  });

  it('validatePassword returns the user on success and updates last_login', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 1 }], null] as Tuple)
      .mockResolvedValueOnce([[userRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[{ password_hash: 'h' }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple);
    (bcrypt.compare as jest.Mock).mockResolvedValueOnce(true);
    const svc = new UserService(pool);
    const out = await svc.validatePassword('a@b', 'good');
    expect(out?.id).toBe(1);
  });

  it('validatePassword propagates internal errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    await expect(svc.validatePassword('a@b', 'p')).rejects.toThrow('boom');
  });

  it('validatePassword returns null when user inactive', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 1 }], null] as Tuple)
      .mockResolvedValueOnce([[{ ...userRow, is_active: 0 }], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new UserService(pool);
    expect(await svc.validatePassword('a@b', 'p')).toBeNull();
  });
});

describe('UserService getters / stats', () => {
  it('countDutiesAhead counts the shifts and on-call periods ahead of the person asked for', async () => {
    expect(await new UserService(makePool().pool).countDutiesAhead(7)).toEqual({ futureShifts: 3, futureOnCallPeriods: 2 });
  });

  it('getUsersByDepartment + getUsersByRole forward to getAllUsers', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[userRow], null] as Tuple);
    const svc = new UserService(pool);
    expect((await svc.getUsersByDepartment(3)).length).toBe(1);
    expect((await svc.getUsersByRoleId(2)).length).toBe(1);
  });

  it('getUserStatistics returns aggregates and bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ count: 10 }], null] as Tuple)
      .mockResolvedValueOnce([[{ count: 8 }], null] as Tuple)
      .mockResolvedValueOnce([[{ role: 'admin', count: 1 }], null] as Tuple)
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new UserService(pool);
    const s = await svc.getUserStatistics();
    expect(s.total).toBe(10);
    expect(s.inactive).toBe(2);
    expect(s.byRole[0].role).toBe('admin');
    await expect(svc.getUserStatistics()).rejects.toThrow(/boom/);
  });
});
