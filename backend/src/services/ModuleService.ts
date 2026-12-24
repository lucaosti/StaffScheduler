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
import { readModules, writeModules, invalidateModuleCache } from './moduleCache';

export interface Module {
  id: number;
  code: string;
  name: string;
  description: string | null;
  isEnabled: boolean;
  updatedAt: Date;
}

/**
 * SQL condition: the module is on. For queries that must skip the data of a
 * module that is off, on a request that no module guard stops.
 */
export const moduleEnabledSql = (code: string): string =>
  `EXISTS (SELECT 1 FROM modules m WHERE m.code = '${code}' AND m.is_enabled = TRUE)`;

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
    let cache = readModules();
    if (cache === null) {
      const modules = await this.list();
      cache = new Map(modules.map((m) => [m.code, m.isEnabled]));
      writeModules(cache);
    }
    return cache.get(code) ?? false;
  }

  /** The codes of the modules that are on. */
  async listEnabled(): Promise<string[]> {
    return (await this.list()).filter((m) => m.isEnabled).map((m) => m.code);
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
