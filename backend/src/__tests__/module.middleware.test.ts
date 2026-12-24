/**
 * requireModule, with the real ModuleService and its cache: only the database
 * is a stub, so the answers follow the `modules` table.
 */

import express from 'express';
import request from 'supertest';

const mockExecute = jest.fn();
jest.mock('../config/database', () => ({
  database: { getPool: () => ({ execute: mockExecute }) },
}));

import { authenticate, requireModule } from '../middleware/auth';
import { invalidateModuleCache, resetModuleCacheForTests } from '../services/moduleCache';

/** The guard in front of the real sign-in check, as the kiosk punch mounts it before any user is known. */
const get = (code: string) => {
  const app = express();
  app.get('/open', requireModule(code), (_req, res) => {
    res.json({ success: true, data: 'reached' });
  });
  app.get('/signed-in', requireModule(code), authenticate, (_req, res) => {
    res.json({ success: true });
  });
  return (path: string) => request(app).get(path);
};

const storeModule = (code: string, isEnabled: boolean) =>
  mockExecute.mockResolvedValue([[{ id: 1, code, name: code, is_enabled: Number(isEnabled) }], []]);

beforeEach(() => {
  mockExecute.mockReset();
  resetModuleCacheForTests();
});

describe('requireModule', () => {
  it('lets the request through when the module is on', async () => {
    storeModule('reporting', true);
    const res = await get('reporting')('/open');
    expect(res.status).toBe(200);
    expect(res.body.data).toBe('reached');
  });

  it.each([
    ['is off', 'reporting'],
    ['is not in the table', 'unknown'],
  ])('answers 404 when the module %s', async (_when, code) => {
    storeModule('reporting', false);
    const res = await get(code)('/open');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'Not Found' } });
  });

  it('hides a module that is off before asking who is calling', async () => {
    storeModule('reporting', false);
    expect((await get('reporting')('/signed-in')).status).toBe(404);

    storeModule('reporting', true);
    await invalidateModuleCache();
    expect((await get('reporting')('/signed-in')).status).toBe(401);
  });

  it('keeps its answer until the cache is invalidated, then follows the switch', async () => {
    storeModule('reporting', true);
    expect((await get('reporting')('/open')).status).toBe(200);

    storeModule('reporting', false);
    expect((await get('reporting')('/open')).status).toBe(200);
    await invalidateModuleCache();
    expect((await get('reporting')('/open')).status).toBe(404);
  });

  it('answers 503, and lets nobody through, when the table cannot be read', async () => {
    mockExecute.mockRejectedValue(new Error('db unreachable'));
    const res = await get('reporting')('/open');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });
});
