/**
 * UserService unit tests.
 */

import { UserService } from '../services/UserService';

const mockCancelFutureAssignments = jest.fn();
jest.mock('../services/futureShifts', () => ({
  cancelFutureAssignments: (...args: unknown[]) => mockCancelFutureAssignments(...args),
}));
const mockTakeOffCall = jest.fn();
jest.mock('../services/OnCallService', () => ({
  OnCallService: class {
    takeOffForEndedAccount = (...args: unknown[]) => mockTakeOffCall(...args);
    countDutiesAhead = async (id: number) => (id === 7 ? 2 : 0);
  },
}));

const buildUserRow = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  email: 'a@x.com',
  first_name: 'A',
  last_name: 'B',
  role: 'employee',
  employee_id: 'E-007',
  phone: null,
  is_active: 1,
  last_login: null,
  created_at: '2026-04-26',
  updated_at: '2026-04-26',
  ...overrides,
});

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
  it('rolls back when the email already exists', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 1 }], null]);
    const service = new UserService(pool);
    await expect(
      service.createUser({ email: 'dup@x.com', password: 'pw', firstName: 'A', lastName: 'B', role: 'employee' } as never)
    ).rejects.toThrow(/already exists/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('inserts the user, links departments and skills, and commits', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // dup check
      .mockResolvedValueOnce([{ insertId: 7 }, null]) // insert user
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // default role
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // dept link
      .mockResolvedValueOnce([[{ org_unit_id: 4 }], null]) // the department's org unit
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // unit membership
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // skill link
    execute
      .mockResolvedValueOnce([[buildUserRow()], null]) // refetch base row
      .mockResolvedValueOnce([[], null]) // departments
      .mockResolvedValueOnce([[], null]); // skills

    const service = new UserService(pool);
    const created = await service.createUser({
      email: 'a@x.com',
      password: 'pw',
      firstName: 'A',
      lastName: 'B',
      role: 'employee',
      departmentIds: [3],
      skillIds: [9],
    } as never);
    expect(created.id).toBe(7);
    expect(conn.commit).toHaveBeenCalled();
  });

  const newUser = { email: 'a@x.com', password: 'pw', firstName: 'A', lastName: 'B' };
  const unitInsert = (conn: { execute: jest.Mock }) =>
    conn.execute.mock.calls.find(([sql]) => sql.includes('INSERT INTO user_org_units'))?.[1];

  it('makes the chosen org unit primary and adds each department unit once', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([{ insertId: 7 }, null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // default role
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[{ org_unit_id: 4 }, { org_unit_id: 5 }, { org_unit_id: 4 }], null]);
    execute
      .mockResolvedValueOnce([[buildUserRow()], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[], null]);

    await new UserService(pool).createUser({ ...newUser, orgUnitId: 5, departmentIds: [1, 2, 3] });
    expect(unitInsert(conn)).toEqual([7, 5, 1, 7, 4, 0]);
  });

  it('refuses an account that would belong to no org unit', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]).mockResolvedValueOnce([{ insertId: 7 }, null]);
    await expect(new UserService(pool).createUser(newUser)).rejects.toThrow(/Choose an org unit/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('accepts none when the caller says nobody can choose one', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]).mockResolvedValueOnce([{ insertId: 7 }, null]);
    execute
      .mockResolvedValueOnce([[buildUserRow()], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[], null]);
    await new UserService(pool).createUser({ ...newUser, orgUnitId: null });
    expect(unitInsert(conn)).toBeUndefined();
    expect(conn.commit).toHaveBeenCalled();
  });
});

describe('UserService.getUserById', () => {
  it('returns null when the user is missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new UserService(pool);
    expect(await service.getUserById(99)).toBeNull();
  });

  it('hydrates departments and skills', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildUserRow()], null])
      .mockResolvedValueOnce([[{ id: 1, name: 'Emergency' }], null])
      .mockResolvedValueOnce([
        [{ id: 11, name: 'Triage', description: '', is_active: 1, created_at: '2026-04-26' }],
        null,
      ]);
    const service = new UserService(pool);
    const user = await service.getUserById(7);
    expect(user?.departments).toHaveLength(1);
    expect(user?.skills).toHaveLength(1);
  });
});

describe('UserService.getUserByEmail', () => {
  it('returns null when no row matches', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new UserService(pool);
    expect(await service.getUserByEmail('nope@x')).toBeNull();
  });
});

describe('UserService.getAllUsers', () => {
  it('layers filters: role, departmentId, isActive, search', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildUserRow()], null]);
    const service = new UserService(pool);
    await service.getAllUsers({ roleId: 1, departmentId: 3, isActive: false, search: 'demo' });
    const sql = execute.mock.calls[0][0] as string;
    expect(sql).toMatch(/JOIN user_departments/);
    expect(sql).toMatch(/JOIN user_roles/);
    expect(sql).toMatch(/u\.is_active = \?/);
    expect(sql).toMatch(/LIKE \?/);
  });
});

describe('UserService.updateUser', () => {
  it('refuses an email collision on another user', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 99 }], null]);
    const service = new UserService(pool);
    await expect(service.updateUser(7, { email: 'dup@x.com' } as never)).rejects.toThrow(/already exists/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('builds a partial UPDATE for the supplied fields', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // email collision check absent for this case
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // UPDATE
    execute
      .mockResolvedValueOnce([[buildUserRow({ first_name: 'X' })], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[], null]);
    const service = new UserService(pool);
    const updated = await service.updateUser(7, { firstName: 'X' } as never);
    expect(updated.firstName).toBe('X');
    expect(conn.commit).toHaveBeenCalled();
  });
});

describe('UserService.deleteUser', () => {
  it('soft-deletes by flipping is_active', async () => {
    const { pool, conn } = makePool();
    // First call: existence check (SELECT), second call: soft-delete (UPDATE).
    conn.execute
      .mockResolvedValueOnce([[{ id: 7 }], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const service = new UserService(pool);
    expect(await service.deleteUser(7, 1)).toBe(true);
    expect(conn.execute.mock.calls[1][0]).toMatch(/UPDATE users SET is_active = 0/);
    expect(mockCancelFutureAssignments).toHaveBeenCalledWith(conn, 7);
    expect(mockTakeOffCall).toHaveBeenCalledWith(conn, 7, 1);
  });

  it('throws User not found when the user does not exist', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const service = new UserService(pool);
    await expect(service.deleteUser(99)).rejects.toThrow('User not found');
  });
});

describe('UserService.validatePassword', () => {
  it('returns null when the user is inactive', async () => {
    const { pool, execute } = makePool();
    // getUserByEmail -> getUserById path
    execute
      .mockResolvedValueOnce([[{ id: 7 }], null]) // getUserByEmail base row
      .mockResolvedValueOnce([[buildUserRow({ is_active: 0 })], null]) // getUserById row
      .mockResolvedValueOnce([[], null]) // depts
      .mockResolvedValueOnce([[], null]); // skills
    const service = new UserService(pool);
    expect(await service.validatePassword('a@x.com', 'pw')).toBeNull();
  });
});

describe('UserService.getUserStatistics', () => {
  it('combines total, active, and per-role counts', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ count: 10 }], null])
      .mockResolvedValueOnce([[{ count: 8 }], null])
      .mockResolvedValueOnce([[{ role: 'employee', count: 6 }, { role: 'manager', count: 2 }], null]);
    const service = new UserService(pool);
    const stats = await service.getUserStatistics();
    expect(stats.total).toBe(10);
    expect(stats.active).toBe(8);
    expect(stats.inactive).toBe(2);
    expect(stats.byRole).toHaveLength(2);
  });
});
