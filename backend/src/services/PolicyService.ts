/**
 * Policy CRUD + scoped lookup.
 *
 * Policies represent imposed rules. Each policy has an owner; exceptions to
 * a policy must be approved by that owner (or by whoever the
 * `Policy.Exception` workflow names).
 *
 * `policy_value` is JSON so each `policy_key` can encode its parameters
 * (for example `min_rest_hours` -> `{ "hours": 11 }`).
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { z } from 'zod';
import { NotFoundError, ValidationError } from '../errors';
import { assertNotCut, UNPAGINATED_LIMIT } from '../utils/sql';
import { logger } from '../config/logger';
import { createPolicyBody, updatePolicyBody } from '../schemas';

type CreatePolicyInput = z.infer<typeof createPolicyBody> & { imposedByUserId: number };
type UpdatePolicyInput = z.infer<typeof updatePolicyBody>;
type PolicyScope = CreatePolicyInput['scopeType'];

export interface Policy {
  id: number;
  scopeType: PolicyScope;
  scopeId: number | null;
  /** Null for the global scope, or when the unit, schedule or template no longer exists. */
  scopeName: string | null;
  policyKey: string;
  policyValue: unknown;
  /** The skills of a `skill_required` policy. */
  skillNames: string | null;
  description: string | null;
  imposedByUserId: number;
  imposedByName: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

const parseValue = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
};

const mapRow = (row: RowDataPacket): Policy => ({
  id: row.id as number,
  scopeType: row.scope_type as PolicyScope,
  scopeId: (row.scope_id as number | null) ?? null,
  scopeName: row.scope_name as string | null,
  policyKey: row.policy_key as string,
  policyValue: parseValue(row.policy_value),
  skillNames: row.skill_names as string | null,
  description: (row.description as string | null) ?? null,
  imposedByUserId: row.imposed_by_user_id as number,
  imposedByName: row.imposed_by_name as string,
  isActive: Boolean(row.is_active),
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const SELECT_POLICY = `
  SELECT p.*, COALESCE(ou.name, s.name, st.name) AS scope_name,
         CONCAT(u.first_name, ' ', u.last_name) AS imposed_by_name,
         (SELECT GROUP_CONCAT(k.name ORDER BY k.name SEPARATOR ', ')
            FROM skills k
           WHERE p.policy_key = 'skill_required'
             AND k.id MEMBER OF (p.policy_value->'$.skillIds')) AS skill_names
    FROM policies p
    JOIN users u ON u.id = p.imposed_by_user_id
    LEFT JOIN org_units ou ON p.scope_type = 'org_unit' AND ou.id = p.scope_id
    LEFT JOIN schedules s ON p.scope_type = 'schedule' AND s.id = p.scope_id
    LEFT JOIN shift_templates st ON p.scope_type = 'shift_template' AND st.id = p.scope_id`;

export class PolicyService {
  constructor(private pool: Pool | PoolConnection) {}

  async list(activeOnly = false): Promise<Policy[]> {
    const where = activeOnly ? ' WHERE p.is_active = 1' : '';
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${SELECT_POLICY}${where} ORDER BY p.scope_type ASC, p.policy_key ASC ${UNPAGINATED_LIMIT}`
    );
    assertNotCut(rows, 'policies');
    return rows.map(mapRow);
  }

  async getById(id: number): Promise<Policy | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${SELECT_POLICY} WHERE p.id = ?`,
      [id]
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * Active policies that apply to one assignment: the global ones, and those
   * of its schedule, its template and every org unit the person belongs to.
   */
  async listApplicable(ctx: {
    orgUnitIds: number[];
    scheduleId: number | null;
    shiftTemplateId: number | null;
  }): Promise<Policy[]> {
    const all = await this.list(true);
    return all.filter((p) => {
      switch (p.scopeType) {
        case 'global':
          return true;
        case 'org_unit':
          return p.scopeId !== null && ctx.orgUnitIds.includes(p.scopeId);
        case 'schedule':
          return p.scopeId !== null && p.scopeId === ctx.scheduleId;
        case 'shift_template':
          return p.scopeId !== null && p.scopeId === ctx.shiftTemplateId;
      }
    });
  }

  async create(input: CreatePolicyInput): Promise<Policy> {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO policies
         (scope_type, scope_id, policy_key, policy_value, description, imposed_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        input.scopeType,
        input.scopeId ?? null,
        input.policyKey,
        JSON.stringify(input.policyValue),
        input.description ?? null,
        input.imposedByUserId,
      ]
    );
    const created = await this.getById(res.insertId);
    if (!created) throw new Error('Failed to create policy');
    logger.info(`Policy created: id=${created.id} key=${created.policyKey}`);
    return created;
  }

  async update(id: number, patch: UpdatePolicyInput): Promise<Policy> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Policy not found');
    const merged: Policy = {
      ...existing,
      scopeType: patch.scopeType ?? existing.scopeType,
      scopeId: patch.scopeId !== undefined ? patch.scopeId : existing.scopeId,
      policyKey: patch.policyKey ?? existing.policyKey,
      policyValue: patch.policyValue !== undefined ? patch.policyValue : existing.policyValue,
      description: patch.description !== undefined ? patch.description : existing.description,
      isActive: patch.isActive ?? existing.isActive,
    };
    // Checked as a whole, because a patch holds only a part of the policy. One
    // saved before its value was checked can still be switched off.
    const issue = merged.isActive ? createPolicyBody.safeParse(merged).error?.issues[0] : undefined;
    if (issue) throw new ValidationError(`${issue.path.join('.')}: ${issue.message}`);
    await this.pool.execute(
      `UPDATE policies
          SET scope_type = ?, scope_id = ?, policy_key = ?, policy_value = ?, description = ?, is_active = ?
        WHERE id = ?`,
      [
        merged.scopeType,
        merged.scopeId,
        merged.policyKey,
        JSON.stringify(merged.policyValue ?? null),
        merged.description,
        merged.isActive ? 1 : 0,
        id,
      ]
    );
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to refresh policy');
    return refreshed;
  }

  /**
   * Active GLOBAL policy values for the given keys, keyed by `policy_key`.
   * One key can have several active policies, and all of them hold.
   *
   * The seam that lets an organization's own regulatory rule set — including
   * one seeded from a jurisdiction preset (see `CompliancePresetService`) —
   * participate in `ComplianceEngine`'s policy resolution chain the same way
   * a personal contract or preference already does. Scoped to `global` only:
   * per-org-unit regulatory layering is a real future need, but adding it
   * here without a caller that resolves a user's org unit would be an
   * unused, untested branch.
   */
  async getGlobalValues(keys: string[]): Promise<Record<string, unknown[]>> {
    if (keys.length === 0) return {};
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT policy_key, policy_value FROM policies
        WHERE scope_type = 'global' AND is_active = 1
          AND policy_key IN (${keys.map(() => '?').join(', ')})`,
      keys
    );
    const out: Record<string, unknown[]> = {};
    for (const row of rows) (out[row.policy_key as string] ??= []).push(parseValue(row.policy_value));
    return out;
  }

  async remove(id: number): Promise<void> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Policy not found');
    await this.pool.execute(`DELETE FROM policies WHERE id = ?`, [id]);
  }
}
