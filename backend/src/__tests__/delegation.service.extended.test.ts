/**
 * DelegationService — extended unit tests.
 *
 * Covers:
 *   - createDelegation: writes audit log entry
 *   - createDelegation: scopeOrgUnitId passed when provided
 *   - revokeDelegation: happy path (marks is_active = FALSE, writes audit log)
 *   - listForUser: returns all delegations (as delegator or delegatee)
 *   - listForUser: returns empty array when none found
 *   - getDelegationById: returns null when not found
 *   - getDelegationById: returns mapped delegation when found
 */

import { DelegationService } from '../services/DelegationService';
import { orgWide } from './helpers/permissions';

// ──────────────────────────────────────────────────────────────────────────────
// Pool mock helper
// ──────────────────────────────────────────────────────────────────────────────

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as unknown as import('mysql2/promise').Pool, execute };
};

// Shared fixtures
const futureDate = new Date(Date.now() + 86_400_000 * 7);

const makeDelegationRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  delegator_id: 10,
  delegatee_id: 20,
  permission_codes: JSON.stringify(['timeoff.approve', 'schedule.read']),
  scope_org_unit_id: null,
  starts_at: new Date(),
  expires_at: futureDate,
  is_active: 1,
  created_at: new Date(),
  updated_at: new Date(),
  ...overrides,
});

// ──────────────────────────────────────────────────────────────────────────────
// createDelegation — additional paths
// ──────────────────────────────────────────────────────────────────────────────

describe('DelegationService.createDelegation — additional paths', () => {
  it('includes scopeOrgUnitId in the INSERT when provided', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ code: 'timeoff.approve' }], null])     // the delegator's own role codes
      .mockResolvedValueOnce([{ insertId: 1, affectedRows: 1 }, null])  // INSERT delegation
      .mockResolvedValueOnce([{ insertId: 1 }, null])                    // audit_logs INSERT
      .mockResolvedValueOnce([[makeDelegationRow()], null]);               // getDelegationById

    const svc = new DelegationService(pool);
    await svc.createDelegation({ id: 10, ...orgWide(['timeoff.approve']) }, {
      delegateeId: 20,
      permissionCodes: ['timeoff.approve'],
      expiresAt: futureDate,
      scopeOrgUnitId: 5,
    });

    // The second execute call is the INSERT (after the role codes); verify scopeOrgUnitId param is present
    const insertArgs = execute.mock.calls[1][1] as unknown[];
    expect(insertArgs[3]).toBe(5);  // scope_org_unit_id is the 4th value-param
  });

  it('writes an audit log entry after successful creation', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ code: 'timeoff.approve' }], null])     // the delegator's own role codes
      .mockResolvedValueOnce([{ insertId: 42, affectedRows: 1 }, null])  // INSERT delegation
      .mockResolvedValueOnce([{ insertId: 1 }, null])                     // audit INSERT
      .mockResolvedValueOnce([[makeDelegationRow({ id: 42 })], null]);     // getDelegationById

    const svc = new DelegationService(pool);
    await svc.createDelegation({ id: 10, ...orgWide(['timeoff.approve']) }, {
      delegateeId: 20,
      permissionCodes: ['timeoff.approve'],
      expiresAt: futureDate,
    });

    // The third execute call is the audit_logs INSERT (after the role codes and the INSERT)
    expect(execute.mock.calls[2][0]).toContain('INSERT INTO audit_logs');
    const auditArgs = execute.mock.calls[2][1] as unknown[];
    expect(auditArgs[2]).toBe('delegation.grant');
  });

  it('still resolves even if audit log INSERT fails (silent error)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ code: 'timeoff.approve' }], null])     // the delegator's own role codes
      .mockResolvedValueOnce([{ insertId: 1, affectedRows: 1 }, null])   // INSERT delegation
      .mockRejectedValueOnce(new Error('audit table locked'))             // audit log fails
      .mockResolvedValueOnce([[makeDelegationRow()], null]);               // getDelegationById

    const svc = new DelegationService(pool);
    // Should not throw — audit errors are swallowed
    await expect(
      svc.createDelegation({ id: 10, ...orgWide(['timeoff.approve']) }, {
        delegateeId: 20,
        permissionCodes: ['timeoff.approve'],
        expiresAt: futureDate,
      })
    ).resolves.toBeDefined();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// revokeDelegation — happy path
// ──────────────────────────────────────────────────────────────────────────────

describe('DelegationService.revokeDelegation — happy path', () => {
  it('marks the delegation inactive and writes an audit log', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 1, delegator_id: 10 }], null])  // SELECT
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])             // UPDATE is_active
      .mockResolvedValueOnce([{ insertId: 1 }, null]);                // audit INSERT

    const svc = new DelegationService(pool);
    await expect(svc.revokeDelegation(1, 10)).resolves.toBeUndefined();

    // UPDATE call
    expect(execute.mock.calls[1][0]).toContain('UPDATE delegations SET is_active = FALSE');
    expect(execute.mock.calls[1][1]).toEqual([1]);

    // Audit log call
    expect(execute.mock.calls[2][0]).toContain('INSERT INTO audit_logs');
    expect(execute.mock.calls[2][1]![2]).toBe('delegation.revoke');
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// listForUser
// ──────────────────────────────────────────────────────────────────────────────

describe('DelegationService.listForUser', () => {
  it('returns all delegations for a user (both as delegator and delegatee)', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[
      makeDelegationRow({ id: 1, delegator_id: 10, delegatee_id: 20 }),
      makeDelegationRow({ id: 2, delegator_id: 30, delegatee_id: 10 }),
    ], null]);

    const svc = new DelegationService(pool);
    const result = await svc.listForUser(10);

    expect(result).toHaveLength(2);
    expect(result[0].id).toBe(1);
    expect(result[1].id).toBe(2);
    expect(result[0].permissionCodes).toContain('timeoff.approve');
  });

  it('returns an empty array when the user has no delegations', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);

    const svc = new DelegationService(pool);
    const result = await svc.listForUser(99);

    expect(result).toEqual([]);
  });

  it('names the two people and the org unit', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[
      makeDelegationRow({
        delegator_name: 'Anna Rossi', delegatee_name: 'Luca Verdi', scope_org_unit_id: 5, scope_org_unit_name: 'Ward A', is_active: 0,
      }),
    ], null]);

    const svc = new DelegationService(pool);
    const [d] = await svc.listForUser(10);

    expect(d).toMatchObject({
      delegatorName: 'Anna Rossi', delegateeName: 'Luca Verdi', scopeOrgUnitId: 5, scopeOrgUnitName: 'Ward A', isActive: false,
    });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// getDelegationById
// ──────────────────────────────────────────────────────────────────────────────

describe('DelegationService.getDelegationById', () => {
  it('returns null when no delegation matches the id', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);

    const svc = new DelegationService(pool);
    const result = await svc.getDelegationById(999);

    expect(result).toBeNull();
  });

  it('returns a correctly mapped delegation when found', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[makeDelegationRow({ id: 7 })], null]);

    const svc = new DelegationService(pool);
    const result = await svc.getDelegationById(7);

    expect(result).not.toBeNull();
    expect(result!.id).toBe(7);
    expect(result!.delegatorId).toBe(10);
    expect(result!.delegateeId).toBe(20);
    expect(result!.permissionCodes).toEqual(['timeoff.approve', 'schedule.read']);
    expect(result!.isActive).toBe(true);
  });
});
