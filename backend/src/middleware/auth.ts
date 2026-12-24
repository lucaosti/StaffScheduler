/**
 * Authentication & Authorization Middleware
 *
 * JWT-based authentication plus permission-based authorization. The former
 * hardcoded role checks (`requireAdmin` / `requireManager` / `requireRole`)
 * have been replaced by `requirePermission(code)`, which consults the user's
 * effective permissions resolved from the configurable RBAC model. The token
 * carries only the user id; permissions are resolved from the database on every
 * request so role/permission changes take effect immediately.
 *
 * @author Luca Ostinelli
 */

import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { User } from '../types';
import { UserService } from '../services/UserService';
import { RbacService } from '../services/RbacService';
import { ModuleService } from '../services/ModuleService';
import { config } from '../config';
import { logger } from '../config/logger';
import { database } from '../config/database';
import { isInfrastructureError, OUTAGE_RETRY_AFTER_SECONDS } from '../utils/infrastructureError';
import {
  blacklistJti,
  isJtiBlacklisted,
  getAuthContext,
  setAuthContext,
  invalidateAuthContext as invalidateAuthContextStore,
} from '../services/cacheStore';

// Single ModuleService instance per process — shares the in-process cache.
// Exported so routes that mutate module state (routes/modules.ts) invalidate
// the same cache this middleware reads, instead of toggling a separate
// instance whose change would never be observed here.
let _moduleService: ModuleService | null = null;
export const getModuleService = (): ModuleService => {
  if (!_moduleService) _moduleService = new ModuleService(database.getPool());
  return _moduleService;
};

// Server-side JWT revocation and the per-user auth-context cache both live in
// the shared cache store (Redis when reachable, in-process fallback otherwise)
// — see services/cacheStore.ts for why. The blacklist is always active because
// token revocation is security-critical and cheap; a token revoked on logout
// must stay revoked across restarts and sibling instances.
const DEFAULT_JTI_TTL_MS = 24 * 60 * 60 * 1000;

export const addToBlacklist = async (jti: string, expiresAt?: number): Promise<void> => {
  // expiresAt is the token's own expiry (ms): revoke exactly until then so the
  // entry self-cleans and never outlives the token it blocks.
  const ttlMs = expiresAt ? Math.max(1, expiresAt - Date.now()) : DEFAULT_JTI_TTL_MS;
  await blacklistJti(jti, ttlMs);
};

// The auth-context cache stays OPT-IN via AUTH_PERMISSION_CACHE_TTL_MS (default
// 0 = disabled), so permission/role changes apply immediately out of the box.
// What changed with Redis: when enabled, the cache is now shared and its
// invalidation is instantly visible to every instance (a DEL, not a local
// map delete), so a short TTL no longer means per-instance staleness. Left
// opt-in deliberately: delegations expire on a timestamp the cache cannot
// observe until TTL, so enabling it is a conscious latency/staleness trade.
const _getCachedAuthContext = async (userId: number): Promise<User | null> => {
  if (config.auth.permissionCacheTtlMs <= 0) return null;
  const json = await getAuthContext(userId);
  if (!json) return null;
  try {
    return JSON.parse(json) as User;
  } catch {
    return null;
  }
};

const _setCachedAuthContext = async (userId: number, user: User): Promise<void> => {
  const ttl = config.auth.permissionCacheTtlMs;
  if (ttl <= 0) return;
  await setAuthContext(userId, JSON.stringify(user), ttl);
};

/** Drops a user's cached auth context (call after changing their grants). */
export const invalidateAuthContext = async (userId: number): Promise<void> => {
  await invalidateAuthContextStore(userId);
};

// Extend Express Request to include user and token JTI
declare module 'express-serve-static-core' {
  interface Request {
    user?: User;
    tokenJti?: string;
    tokenExp?: number; // ms timestamp of token expiry, used to set blacklist TTL
  }
}

/**
 * JWT Token Payload Interface
 */
interface JWTPayload {
  userId: string;
  jti?: string;
  iat?: number;
  exp?: number;
}

/**
 * Returns true when the authenticated user holds the given permission code.
 * Safe to call in route bodies for finer-grained, in-handler authorization.
 */
export const userHasPermission = (user: User | undefined, code: string): boolean =>
  Boolean(user?.permissions?.includes(code));

/** The access token a request presents: the httpOnly cookie first, then `Authorization: Bearer`. */
const readAccessToken = (req: Request): string | undefined => {
  const cookieToken: string | undefined = req.cookies?.token;
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : undefined;
  return cookieToken || bearerToken;
};

/**
 * Blacklists the access token a request presents, if it is still a valid one.
 *
 * For logout, which deliberately does not sit behind `authenticate` (#816): a
 * logout must succeed — and revoke the refresh session — when the access
 * token has already expired, which is exactly when `authenticate` would 401.
 * An expired or forged token is skipped rather than rejected: the first is
 * already dead, the second was never alive, so there is nothing to revoke.
 */
export const revokePresentedAccessToken = async (req: Request): Promise<void> => {
  const token = readAccessToken(req);
  if (!token) return;
  let decoded: JWTPayload;
  try {
    decoded = jwt.verify(token, config.jwt.secret) as JWTPayload;
  } catch {
    return;
  }
  if (decoded.jti) await addToBlacklist(decoded.jti, decoded.exp ? decoded.exp * 1000 : undefined);
};

/** Whether the current outage has been logged; reset by the next successful authentication. */
let outageLogged = false;

/**
 * Main Authentication Middleware
 *
 * Validates JWT tokens, loads the user and their effective permissions into the
 * request context. All protected routes must use this middleware.
 */
export const authenticate = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = readAccessToken(req);

    if (!token) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'MISSING_TOKEN',
          message: 'Authorization token is required'
        }
      });
    }

    let decodedToken: JWTPayload;
    try {
      decodedToken = jwt.verify(token, config.jwt.secret) as JWTPayload;
    } catch (_error) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_TOKEN',
          message: 'Invalid or expired token'
        }
      });
    }

    if (decodedToken.jti && (await isJtiBlacklisted(decodedToken.jti))) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'TOKEN_REVOKED',
          message: 'Token has been revoked'
        }
      });
    }

    if (decodedToken.jti) {
      req.tokenJti = decodedToken.jti;
      if (decodedToken.exp) req.tokenExp = decodedToken.exp * 1000; // convert JWT seconds to ms
    }

    const pool = database.getPool();
    const userService = new UserService(pool);
    const rawUserId = decodedToken.userId;
    if (typeof rawUserId !== 'string' && typeof rawUserId !== 'number') {
      return res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid token payload' } });
    }
    const userId = parseInt(String(rawUserId), 10);
    if (isNaN(userId) || userId <= 0) {
      return res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid token payload' } });
    }

    const cachedUser = await _getCachedAuthContext(userId);
    if (cachedUser) {
      req.user = cachedUser;
      return next();
    }

    const user = await userService.getUserById(userId);
    if (!user || !user.isActive) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'USER_NOT_FOUND',
          message: 'User not found or inactive'
        }
      });
    }

    // Resolve effective permissions and role assignments for this request.
    const rbac = new RbacService(pool);
    const [permissions, roles] = await Promise.all([
      rbac.getEffectivePermissions(userId),
      rbac.getUserRoles(userId),
    ]);
    user.permissions = permissions;
    user.roles = roles;

    // Compute the org-unit scope for data filtering. For users with no scoped
    // roles this is a no-op (null = full access, zero extra queries).
    user.allowedOrgUnitIds = await rbac.computeAllowedOrgUnitIds(roles);

    // The org-unit scope of each delegated code, which overrides the role scope
    // for that code (AccessPolicy.scopeFor). Empty — one query, nothing more —
    // for the common case of a user with no active delegations.
    user.delegationScopes = await rbac.getEffectiveDelegationScopes(userId, user.allowedOrgUnitIds);

    await _setCachedAuthContext(userId, user);
    req.user = user;

    logger.debug('User authenticated', { userId: user.id });
    outageLogged = false;

    next();
  } catch (error) {
    // An outage is not a broken session (#968). With MySQL unreachable every
    // authenticated request answered 500 AUTH_ERROR, which a client cannot
    // tell from a fault in its own credentials. A connectivity failure
    // answers 503 with Retry-After — transient, try again — and is logged
    // once per outage rather than once per request, since during one every
    // request fails the same way. Only a token problem is ever a 401.
    if (isInfrastructureError(error)) {
      if (!outageLogged) {
        logger.error('Authentication unavailable: a dependency cannot be reached', {
          code: (error as { code?: unknown }).code,
          message: (error as Error).message,
        });
        outageLogged = true;
      }
      res.setHeader('Retry-After', String(OUTAGE_RETRY_AFTER_SECONDS));
      return res.status(503).json({
        success: false,
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable, please retry' },
      });
    }
    logger.error('Authentication error:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'AUTH_ERROR',
        message: 'Authentication failed'
      }
    });
  }
};

/**
 * Permission-based Authorization Middleware
 *
 * Restricts access to users holding the given permission code. Replaces the
 * previous role-based guards.
 *
 * @param code - Required permission code (e.g. `schedule.manage`)
 */
export const requirePermission = (code: string) => {
  // Tagged with its code so the authorization matrix suite can read each
  // route's gate off the middleware chain and hold it to the declared table.
  return Object.assign((req: Request, res: Response, next: NextFunction) => {
    const user = req.user;

    if (!user) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required'
        }
      });
    }

    if (!userHasPermission(user, code)) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Insufficient privileges'
        }
      });
    }

    next();
  }, { requiredPermission: code });
};

/**
 * Module-guard Middleware (global check)
 *
 * Returns 404 when the specified module is disabled at the global level.
 * Call this BEFORE `authenticate` on routes where the entire module should
 * be invisible regardless of user context.
 *
 * @param code - Module code to check (e.g. `on_call`, `kiosk`)
 */
export const requireModule = (code: string) => {
  // Tagged like requirePermission, for the authorization matrix suite.
  return Object.assign(async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const enabled = await getModuleService().isEnabled(code);
      if (!enabled) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Not Found' },
        });
      }
      next();
    } catch (err) {
      logger.error('requireModule check failed:', err);
      return res.status(503).json({
        success: false,
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
      });
    }
  }, { requiredModule: code });
};

/**
 * Organization-aware Module-guard Middleware
 *
 * Must be called AFTER `authenticate`. Checks the module state against the
 * authenticated user's organization. If the user has no `organizationName`,
 * falls back to the global module state.
 *
 * Returns 404 when the module is disabled — either globally or by the user's
 * org-specific override — so the route is invisible to the caller.
 *
 * @param code - Module code to check (e.g. `on_call`, `kiosk`)
 */
export const requireModuleForUser = (code: string) => {
  return Object.assign(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgName = req.user?.organizationName ?? null;
      const svc = getModuleService();
      const enabled = orgName
        ? await svc.isEnabledForOrg(code, orgName)
        : await svc.isEnabled(code);

      if (!enabled) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Not Found' },
        });
      }
      next();
    } catch (err) {
      logger.error('requireModuleForUser check failed:', err);
      return res.status(503).json({
        success: false,
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
      });
    }
  }, { requiredModule: code });
};
