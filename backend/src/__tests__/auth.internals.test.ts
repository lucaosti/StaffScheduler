/**
 * Auth middleware internals: JTI blacklist bounds and the hourly prune sweep.
 *
 * The blacklist is a process-local Map with two protections that never fire
 * under ordinary suites: a hard capacity cap (oldest entry evicted first so
 * memory stays bounded even under logout floods) and an hourly interval that
 * sweeps expired entries. Both are exercised here — the sweep through fake
 * timers on a freshly isolated module registry, because the interval is
 * armed at import time.
 */

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../services/UserService');
jest.mock('../services/RbacService');
jest.mock('../config/database', () => ({
  database: { getPool: jest.fn().mockReturnValue({}) },
}));

import { addToBlacklist, authenticate } from '../middleware/auth';
import { config } from '../config';
import { UserService } from '../services/UserService';
import { RbacService } from '../services/RbacService';

const signToken = (payload: Record<string, unknown>) =>
  jwt.sign(payload, config.jwt.secret, { expiresIn: '1h' });

beforeEach(() => {
  (UserService.prototype.getUserById as jest.Mock) = jest
    .fn()
    .mockResolvedValue({ id: 1, email: 'u@x', isActive: true });
  (RbacService.prototype.getEffectivePermissions as jest.Mock) = jest.fn().mockResolvedValue([]);
  (RbacService.prototype.getUserRoles as jest.Mock) = jest.fn().mockResolvedValue([]);
  (RbacService.prototype.getPermissionScopes as jest.Mock) = jest.fn().mockResolvedValue({});
});

const authApp = () => {
  const app = express();
  app.get('/p', authenticate, (_req, res) => {
    res.json({ success: true });
  });
  return app;
};

describe('JTI blacklist capacity cap', () => {
  it('evicts the oldest entry at capacity so a very old revocation can slip through', async () => {
    const far = Date.now() + 3_600_000;
    addToBlacklist('evicted-jti', far);
    // Fill to the 100 000-entry cap: each insert beyond it drops the oldest.
    for (let i = 0; i < 100_000; i++) {
      addToBlacklist(`filler-${i}`, far);
    }

    const res = await request(authApp())
      .get('/p')
      .set('Authorization', `Bearer ${signToken({ userId: 1, jti: 'evicted-jti' })}`);
    expect(res.status).toBe(200);

    // A surviving entry still blocks.
    const blocked = await request(authApp())
      .get('/p')
      .set('Authorization', `Bearer ${signToken({ userId: 1, jti: 'filler-99999' })}`);
    expect(blocked.status).toBe(401);
    expect(blocked.body.error.code).toBe('TOKEN_REVOKED');
  }, 60_000);
});

describe('hourly prune', () => {
  it('sweeps the three memory stores once an hour', () => {
    jest.useFakeTimers();
    try {
      let store: typeof import('../services/cacheStore') | undefined;
      jest.isolateModules(() => {
        store = require('../services/cacheStore');
      });
      const prune = jest.spyOn(store!.MemoryTtlStore.prototype, 'prune');

      jest.advanceTimersByTime(3_600_000 - 1);
      expect(prune).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(prune).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });
});
