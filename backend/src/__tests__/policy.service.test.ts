/**
 * PolicyService + PolicyExceptionService unit tests.
 */

import { PolicyService } from '../services/PolicyService';
import { PolicyExceptionService } from '../services/PolicyExceptionService';

type Tuple = [unknown, unknown];

const policyRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  scope_type: 'global',
  scope_id: null,
  policy_key: 'min_rest_hours',
  policy_value: '{"hours":11}',
  description: 'Min rest',
  imposed_by_user_id: 1,
  is_active: 1,
  created_at: '2026-04-25T12:00:00.000Z',
  updated_at: '2026-04-25T12:00:00.000Z',
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute, getConnection: jest.fn() } as never, execute };
};

describe('PolicyService', () => {
  it('parses JSON policy_value when listing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[policyRow()], null] as Tuple);

    const service = new PolicyService(pool);
    const list = await service.list();
    expect(list).toHaveLength(1);
    expect(list[0].policyValue).toEqual({ hours: 11 });
  });

  it('listApplicable filters by scope', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        policyRow({ id: 1, scope_type: 'global' }),
        policyRow({ id: 2, scope_type: 'org_unit', scope_id: 5 }),
        policyRow({ id: 3, scope_type: 'org_unit', scope_id: 6 }),
        policyRow({ id: 4, scope_type: 'schedule', scope_id: 9 }),
      ],
      null,
    ] as Tuple);

    const service = new PolicyService(pool);
    const result = await service.listApplicable({ orgUnitIds: [5], scheduleId: null, shiftTemplateId: null });
    const ids = result.map((p) => p.id).sort();
    expect(ids).toEqual([1, 2]);
  });

  describe('getGlobalValues', () => {
    it('returns active global policy values keyed by policy_key', async () => {
      const { pool, execute } = makePool();
      execute.mockResolvedValueOnce([
        [
          { policy_key: 'max_hours_week', policy_value: '{"hours":48}' },
          { policy_key: 'min_rest_hours', policy_value: '{"hours":11}' },
          { policy_key: 'min_rest_hours', policy_value: '{"hours":12}' },
        ],
        null,
      ] as Tuple);

      const values = await new PolicyService(pool).getGlobalValues([
        'max_hours_week',
        'min_rest_hours',
      ]);

      expect(values).toEqual({
        max_hours_week: [{ hours: 48 }],
        min_rest_hours: [{ hours: 11 }, { hours: 12 }],
      });
      const [sql, params] = execute.mock.calls[0];
      expect(sql).toContain("scope_type = 'global'");
      expect(sql).toContain('is_active = 1');
      expect(params).toEqual(['max_hours_week', 'min_rest_hours']);
    });

    it('does not query at all for an empty key list', async () => {
      const { pool, execute } = makePool();
      expect(await new PolicyService(pool).getGlobalValues([])).toEqual({});
      expect(execute).not.toHaveBeenCalled();
    });
  });
});

describe('PolicyExceptionService', () => {
  it('hasApproved matches the person as well as the target', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: 1 }], null] as Tuple);
    const service = new PolicyExceptionService(pool);
    const ok = await service.hasApproved(1, 'shift_assignment', 100, 7);
    expect(ok).toBe(true);
    expect(execute.mock.calls[0][0]).toContain('user_id = ?');
    expect(execute.mock.calls[0][1]).toEqual([1, 'shift_assignment', 100, 7]);
  });

  it('bounds the list by the unit of the shift, or by the units of the requester', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await new PolicyExceptionService(pool).list({ orgUnitIds: [4, 5] });
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('d.org_unit_id IN (?, ?)');
    expect(sql).toContain('requested_by_user_id IN (SELECT user_id FROM user_org_units');
    expect(params).toEqual([4, 5, 4, 5]);
  });
});
