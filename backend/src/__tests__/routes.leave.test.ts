/**
 * The leave routes, which live in three routers: what a period uses
 * (`/time-off`), a person's entitlements (`/employment-contracts`) and the
 * public holidays of a unit (`/org`). Who may call them is held by the
 * authorization suite.
 *
 * @author Luca Ostinelli
 */

import express from 'express';
import request from 'supertest';
import { errorHandler } from '../middleware/errorHandler';

const leave = {
  usage: jest.fn(),
  entitlements: jest.fn(),
  setEntitlement: jest.fn(),
  holidays: jest.fn(),
  addHoliday: jest.fn(),
  removeHoliday: jest.fn(),
};
jest.mock('../services/LeaveService', () => ({ LeaveService: jest.fn(() => leave) }));

const audit = jest.fn();
jest.mock('../services/AuditLogService', () => ({ AuditLogService: jest.fn(() => ({ write: audit })) }));

jest.mock('../middleware/auth', () => {
  const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return {
    authenticate: (req: express.Request, _res: unknown, next: () => void) => {
      (req as unknown as { user: unknown }).user = { id: 7, ...require('./helpers/permissions').grantsForRole('admin') };
      next();
    },
    requirePermission: pass,
    requireModuleForUser: pass,
    userHasPermission: () => true,
  };
});

import { createEmploymentContractsRouter } from '../routes/employmentContracts';
import { createOrgRouter } from '../routes/org';
import { createTimeOffRouter } from '../routes/timeOff';

const app = express();
app.use(express.json());
app.use('/time-off', createTimeOffRouter({} as never));
app.use('/employment-contracts', createEmploymentContractsRouter({} as never));
app.use('/org', createOrgRouter({} as never));
app.use(errorHandler);

beforeEach(() => jest.clearAllMocks());

describe('GET /time-off/leave', () => {
  const years = [{ year: 2026, entitlement: 25, taken: 3, requested: 2 }];

  it('counts one\'s own whole days by default', async () => {
    leave.usage.mockResolvedValue([years]);
    const res = await request(app).get('/time-off/leave?startDate=2026-05-04&endDate=2026-05-05');
    expect(res.body).toEqual({ success: true, data: years });
    expect(leave.usage).toHaveBeenCalledWith([
      { userId: 7, startDate: '2026-05-04', endDate: '2026-05-05', partOfDay: false },
    ]);
  });

  it('counts for someone else, and a part of a day', async () => {
    leave.usage.mockResolvedValue([years]);
    await request(app).get('/time-off/leave?userId=9&startDate=2026-05-04&endDate=2026-05-04&partOfDay=true');
    expect(leave.usage).toHaveBeenCalledWith([
      { userId: 9, startDate: '2026-05-04', endDate: '2026-05-04', partOfDay: true },
    ]);
  });

  it('refuses a period that ends before it starts', async () => {
    expect((await request(app).get('/time-off/leave?startDate=2026-05-04&endDate=2026-05-03')).status).toBe(400);
  });
});

it('takes a period of five years, and refuses a longer one asked for or only counted', async () => {
  leave.usage.mockResolvedValue([[]]);
  const count = (endDate: string) => request(app).get(`/time-off/leave?startDate=2026-01-01&endDate=${endDate}`);
  expect((await count('2031-01-01')).status).toBe(200);
  expect((await count('2032-01-01')).status).toBe(400);
  const sent = await request(app).post('/time-off').send({ startDate: '1000-01-01', endDate: '9999-12-31' });
  expect(sent.status).toBe(400);
});

describe('POST /time-off with hours', () => {
  const body = { startDate: '2026-05-04', endDate: '2026-05-04', startTime: '08:00', endTime: '12:00' };

  it.each([
    ['one of the two times', { ...body, endTime: undefined }],
    ['more than one day', { ...body, endDate: '2026-05-05' }],
    ['an end that is not after the start', { ...body, endTime: '08:00' }],
  ])('refuses %s', async (_what, sent) => {
    expect((await request(app).post('/time-off').send(sent)).status).toBe(400);
  });
});

describe('/employment-contracts/users/:userId/leave', () => {
  const url = '/employment-contracts/users/9/leave';
  const entry = { year: 2026, days: 25.5 };

  it('reads the entitlements', async () => {
    leave.entitlements.mockResolvedValue([entry]);
    expect((await request(app).get(url)).body.data).toEqual([entry]);
    expect(leave.entitlements).toHaveBeenCalledWith(9);
  });

  it('sets one, on the record', async () => {
    leave.entitlements.mockResolvedValue([entry]);
    const res = await request(app).put(url).send(entry);
    expect(res.body.data).toEqual([entry]);
    expect(leave.setEntitlement).toHaveBeenCalledWith(9, entry);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'leave_entitlement.set', entityId: 9, after: entry }));
  });

  it.each([{ year: 2026, days: -1 }, { year: 2026, days: 1.2 }, { year: 26, days: 1 }])('refuses %j', async (sent) => {
    expect((await request(app).put(url).send(sent)).status).toBe(400);
    expect(leave.setEntitlement).not.toHaveBeenCalled();
  });
});

describe('public holidays', () => {
  it('lists those of a unit', async () => {
    leave.holidays.mockResolvedValue([{ id: 1 }]);
    expect((await request(app).get('/org/units/4/holidays')).body.data).toEqual([{ id: 1 }]);
    expect(leave.holidays).toHaveBeenCalledWith(4);
  });

  it('adds one, on the record', async () => {
    leave.addHoliday.mockResolvedValue(3);
    const res = await request(app).post('/org/units/4/holidays').send({ date: '2026-12-25', name: 'Christmas' });
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ id: 3 });
    expect(leave.addHoliday).toHaveBeenCalledWith(4, '2026-12-25', 'Christmas');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'public_holiday.create', entityId: 4 }));
  });

  it('refuses one without a name', async () => {
    expect((await request(app).post('/org/units/4/holidays').send({ date: '2026-12-25', name: '' })).status).toBe(400);
  });

  it('removes one, on the record', async () => {
    const res = await request(app).delete('/org/holidays/3');
    expect(res.body).toEqual({ success: true, data: null });
    expect(leave.removeHoliday).toHaveBeenCalledWith(3);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'public_holiday.delete', entityId: 3 }));
  });
});
