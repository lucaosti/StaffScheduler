/**
 * Module Service
 *
 * Manages runtime feature flags stored in the `modules` table. Provides a
 * cached look-up so `requireModule` middleware does not issue a DB query on
 * every single request.
 *
 * The cache itself lives in `./moduleCache` at module scope (not on the
 * instance) and is invalidated across every instance AND every backend replica
 * via Redis pub/sub on each toggle, with a short TTL as a backstop — see that
 * file for why both mechanisms are used.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { NotFoundError } from '../errors';
import { logger } from '../config/logger';
import {
  readGlobalModules,
  writeGlobalModules,
  readOrgModules,
  writeOrgModules,
  invalidateModuleCache,
} from './moduleCache';

export interface Module {
  id: number;
  code: string;
  name: string;
  description: string | null;
  isEnabled: boolean;
  updatedAt: Date;
}

export interface ModuleWithOrgOverride extends Module {
  /** Effective enabled state after applying the org override (same as isEnabled when no override). */
  effectiveEnabled: boolean;
  /** The org-specific override, or null if none is set (global default applies). */
  orgOverride: boolean | null;
}

/**
 * SQL condition: the module is on for the organization named by a column, or
 * globally without an override. For queries that must skip the data of a module
 * that is off, on a request that no module guard stops.
 */
export const moduleEnabledSql = (code: string, organizationColumn: string): string =>
  `EXISTS (SELECT 1 FROM modules m
             LEFT JOIN organization_module_overrides o
               ON o.module_code = m.code AND o.organization_name = ${organizationColumn}
            WHERE m.code = '${code}' AND COALESCE(o.is_enabled, m.is_enabled) = TRUE)`;

export class ModuleService {
  // The flag caches live in ./moduleCache at module scope, not on the instance:
  // several ModuleService instances exist per process (one per router factory),
  // and invalidation must reach every one of them — and every other replica.
  constructor(private pool: Pool) {}

  async list(): Promise<Module[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT id, code, name, description, is_enabled, updated_at FROM modules ORDER BY code ASC'
    );
    return rows.map((r: any) => this.mapRow(r));
  }

  async getByCode(code: string): Promise<Module | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT id, code, name, description, is_enabled, updated_at FROM modules WHERE code = ? LIMIT 1',
      [code]
    );
    return rows.length ? this.mapRow(rows[0] as any) : null;
  }

  async setEnabled(
    code: string,
    isEnabled: boolean,
    actorId?: number | null,
    justification?: string | null
  ): Promise<Module> {
    const before = await this.getByCode(code);
    const [result] = await this.pool.execute<ResultSetHeader>(
      'UPDATE modules SET is_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?',
      [isEnabled ? 1 : 0, code]
    );
    if (result.affectedRows === 0) throw new NotFoundError(`Module not found: ${code}`);
    // A global flag change can alter every org's effective value, so clear all
    // scopes here and on every other replica.
    await invalidateModuleCache();
    logger.info(`Module '${code}' ${isEnabled ? 'enabled' : 'disabled'}`);
    const mod = await this.getByCode(code);
    if (!mod) throw new Error('Failed to retrieve module after update');

    const audit = new (await import('./AuditLogService')).AuditLogService(this.pool);
    await audit.write({
      actorId: actorId ?? null,
      action: 'module.toggle',
      entityType: 'module',
      description: `Module '${code}' ${isEnabled ? 'enabled' : 'disabled'}`,
      justification: justification ?? null,
      before: before as unknown as Record<string, unknown>,
      after: mod as unknown as Record<string, unknown>,
    });

    return mod;
  }

  /**
   * Returns true if the module is enabled. Uses an in-process cache built
   * from a single DB query (all modules) so the hot-path cost is zero after
   * the first check within a process lifetime.
   */
  async isEnabled(code: string): Promise<boolean> {
    let cache = readGlobalModules();
    if (cache === null) {
      const modules = await this.list();
      cache = new Map(modules.map((m) => [m.code, m.isEnabled]));
      writeGlobalModules(cache);
    }
    return cache.get(code) ?? false;
  }

  /**
   * Lists all modules with the org-specific override applied.
   * `orgOverride` is null when no override exists (global default in effect).
   */
  async listWithOrgOverrides(org: string): Promise<ModuleWithOrgOverride[]> {
    const modules = await this.list();
    const overrideMap = await this.loadOrgOverrides(org);
    return modules.map((m) => {
      const override = overrideMap.get(m.code) ?? null;
      return {
        ...m,
        effectiveEnabled: override !== null ? override : m.isEnabled,
        orgOverride: override,
      };
    });
  }

  /** The codes of the modules that are on for an organization, or globally without one. */
  async listEnabled(org: string | null): Promise<string[]> {
    const modules = await this.listWithOrgOverrides(org ?? '');
    return modules.filter((m) => m.effectiveEnabled).map((m) => m.code);
  }

  /**
   * Creates or updates a per-organization module override.
   * org-level override takes priority over the global is_enabled value.
   */
  async setOrgOverride(
    code: string,
    org: string,
    isEnabled: boolean,
    updatedBy?: number | null,
    justification?: string | null
  ): Promise<ModuleWithOrgOverride> {
    const mod = await this.getByCode(code);
    if (!mod) throw new NotFoundError(`Module not found: ${code}`);

    await this.pool.execute(
      `INSERT INTO organization_module_overrides (organization_name, module_code, is_enabled, updated_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE is_enabled = VALUES(is_enabled), updated_by = VALUES(updated_by),
                               updated_at = CURRENT_TIMESTAMP`,
      [org, code, isEnabled ? 1 : 0, updatedBy ?? null]
    );
    await invalidateModuleCache(org);
    logger.info(`Module override: org='${org}' code='${code}' enabled=${isEnabled}`);

    const audit = new (await import('./AuditLogService')).AuditLogService(this.pool);
    await audit.write({
      actorId: updatedBy ?? null,
      action: 'module.org_override',
      entityType: 'module',
      description: `Module '${code}' org override for '${org}': ${isEnabled ? 'enabled' : 'disabled'}`,
      justification: justification ?? null,
      after: { code, org, isEnabled },
    });

    return {
      ...mod,
      effectiveEnabled: isEnabled,
      orgOverride: isEnabled,
    };
  }

  /**
   * Removes the per-org override for a module, reverting to the global default.
   */
  async removeOrgOverride(code: string, org: string): Promise<void> {
    const mod = await this.getByCode(code);
    if (!mod) throw new NotFoundError(`Module not found: ${code}`);

    const [result] = await this.pool.execute<import('mysql2/promise').ResultSetHeader>(
      `DELETE FROM organization_module_overrides WHERE organization_name = ? AND module_code = ?`,
      [org, code]
    );
    await invalidateModuleCache(org);
    if (result.affectedRows === 0) throw new NotFoundError('Override not found');
    logger.info(`Module override removed: org='${org}' code='${code}'`);
  }

  /**
   * Checks whether a module is enabled for a specific organisation.
   * Org override has priority; falls back to the global default.
   */
  async isEnabledForOrg(code: string, org: string): Promise<boolean> {
    const overrideMap = await this.loadOrgOverrides(org);
    if (overrideMap.has(code)) return overrideMap.get(code)!;
    return this.isEnabled(code);
  }

  private async loadOrgOverrides(org: string): Promise<Map<string, boolean>> {
    const cached = readOrgModules(org);
    if (cached) return cached;
    const [rows] = await this.pool.execute<import('mysql2/promise').RowDataPacket[]>(
      `SELECT module_code, is_enabled FROM organization_module_overrides WHERE organization_name = ?`,
      [org]
    );
    const m = new Map<string, boolean>();
    for (const r of rows as any[]) m.set(r.module_code, Boolean(r.is_enabled));
    writeOrgModules(org, m);
    return m;
  }

  private mapRow(r: any): Module {
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description ?? null,
      isEnabled: Boolean(r.is_enabled),
      updatedAt: r.updated_at,
    };
  }
}
