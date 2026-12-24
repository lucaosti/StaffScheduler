/**
 * The request budget, counted once for the whole deployment: the counters live
 * in the shared cache store, so two replicas do not double a limit.
 *
 * Each signed-in person has a budget, so one broken client cannot use up what
 * the others need. A request without a valid token is charged to its address,
 * which people behind one proxy share.
 *
 * @author Luca Ostinelli
 */

import { Request, Response, NextFunction } from 'express';
import { createHash } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { incrementCounter } from '../services/cacheStore';
import { logger } from '../config/logger';

/** The user id in a VALID token, or null. Never an authorization decision. */
const userIdFromToken = (req: Request): number | null => {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : null;
  const token = bearer ?? (req.cookies?.token as string | undefined) ?? null;
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.jwt.secret) as { userId?: number };
    return typeof payload.userId === 'number' ? payload.userId : null;
  } catch {
    return null;
  }
};

/**
 * The limiter also protects the login, so it runs before `authenticate` and
 * reads the token itself. The result only picks a counter: a forged or expired
 * token is charged to the address.
 */
export const rateLimitKey = (req: Request): string => {
  const userId = userIdFromToken(req);
  return userId === null ? `ip:${req.ip ?? 'unknown'}` : `user:${userId}`;
};

interface FixedWindowOptions {
  windowMs: number;
  max: number;
  /** The counter a request is charged to. */
  key: (req: Request) => string;
  /** The error code in the 429 envelope. */
  code: string;
  message: string;
}

/**
 * A fixed-window limiter over the shared counter store, with the standard
 * `RateLimit-*` headers. When the counter cannot be read the request is let
 * through: refusing it would take the API down to enforce a budget.
 */
export const createFixedWindowLimiter =
  ({ windowMs, max, key, code, message }: FixedWindowOptions) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    let count: number;
    let resetTime: Date;
    try {
      ({ count, resetTime } = await incrementCounter(key(req), windowMs));
    } catch (error) {
      logger.warn('Rate limiter could not count a request; admitting it', { error });
      next();
      return;
    }

    const secondsToReset = Math.max(0, Math.ceil((resetTime.getTime() - Date.now()) / 1000));
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - count)));
    res.setHeader('RateLimit-Reset', String(secondsToReset));

    if (count > max) {
      res.setHeader('Retry-After', String(Math.max(1, secondsToReset)));
      res.status(429).json({ success: false, error: { code, message } });
      return;
    }

    next();
  };

/** The global request budget. */
export const createRateLimiter = () =>
  createFixedWindowLimiter({
    windowMs: config.security.rateLimitWindow,
    max: config.security.rateLimitMax,
    key: rateLimitKey,
    code: 'RATE_LIMIT_EXCEEDED',
    message: 'Too many requests, please try again later.',
  });

const CREDENTIAL_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_LINK_MESSAGE = 'Too many password requests, please try again later.';

const createCredentialLimiter = (scope: string, message: string) =>
  createFixedWindowLimiter({
    windowMs: CREDENTIAL_WINDOW_MS,
    max: config.server.env === 'test' ? 1000 : 10,
    key: (req) => `${scope}:${req.ip ?? 'unknown'}`,
    code: 'TOO_MANY_REQUESTS',
    message,
  });

/**
 * Brute-force protection for the login. Keyed by address: with the submitted
 * email as key, anyone could lock a known account out. Lenient in the tests,
 * which sign in many times.
 */
export const createLoginLimiter = () =>
  createCredentialLimiter('login', 'Too many login attempts, please try again later.');

/** The same protection, with its own count, for requesting and using password links. */
export const createPasswordLinkLimiter = () => createCredentialLimiter('password', PASSWORD_LINK_MESSAGE);

/**
 * Bounds the reset emails one address can be sent, whoever asks. Runs after the
 * body is validated. The key is a hash, so the shared store holds no address.
 */
export const createResetAddressLimiter = () =>
  createFixedWindowLimiter({
    windowMs: CREDENTIAL_WINDOW_MS,
    max: 5,
    key: (req) => `password-address:${createHash('sha256').update(req.body.email.toLowerCase()).digest('hex')}`,
    code: 'TOO_MANY_REQUESTS',
    message: PASSWORD_LINK_MESSAGE,
  });
