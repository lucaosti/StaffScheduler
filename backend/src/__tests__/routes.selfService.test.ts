/**
 * What employees do for themselves: take an open shift (`/shifts`) and declare
 * days they cannot work (`/time-off`). Who may call the routes is held by the
 * authorization suite.
 *
 * @author Luca Ostinelli
 */

import express from 'express';
import request from 'supertest';
import { mountRouter } from './helpers/mountRouter';

const openShifts = { listFor: jest.fn(), take: jest.fn() };
jest.mock('../services/OpenShiftService', () => ({ OpenShiftService: jest.fn(() => openShifts) }));

const unavailability = { list: jest.fn(), declare: jest.fn(), remove: jest.fn() };
jest.mock('../services/UnavailabilityService', () => ({ UnavailabilityService: jest.fn(() => unavailability) }));

jest.mock('../middleware/auth', () => {
  const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return {
    authenticate: (req: express.Request, _res: unknown, next: () => void) => {
      (req as unknown as { user: unknown }).user = { id: 7, ...require('./helpers/permissions').grantsForRole('admin') };
      next();
    },
    requirePermission: pass,
    requireModule: pass,
    userHasPermission: () => true,
  };
});

import { createShiftsRouter } from '../routes/shifts';
import { createTimeOffRouter } from '../routes/timeOff';

// `restoreMocks` clears what a factory's jest.fn(() => ...) returns, so each app is built once, here.
const shifts = mountRouter('/shifts', createShiftsRouter({} as never));
const timeOff = mountRouter('/time-off', createTimeOffRouter({} as never));

const DAYS = { startDate: '2033-04-01', endDate: '2033-04-02' };

it('lists the open shifts of the caller', async () => {
  const open = { shifts: [{ id: 4 }] };
  openShifts.listFor.mockResolvedValue(open);
  const res = await request(shifts).get('/shifts/open');
  expect(res.body).toEqual({ success: true, data: open });
  expect(openShifts.listFor).toHaveBeenCalledWith(7);
});

it('gives an open shift to the caller', async () => {
  openShifts.take.mockResolvedValue({ id: 12 });
  const res = await request(shifts).post('/shifts/4/take');
  expect(res.status).toBe(201);
  expect(res.body.data).toEqual({ id: 12 });
  expect(openShifts.take).toHaveBeenCalledWith(4, 7);
});

it('lists the declared days, of everyone for an organization-wide approver', async () => {
  unavailability.list.mockResolvedValue([{ id: 3, ...DAYS }]);
  const res = await request(timeOff).get('/time-off/unavailability');
  expect(res.body.data).toEqual([{ id: 3, ...DAYS }]);
  expect(unavailability.list).toHaveBeenCalledWith(7, undefined);
});

it('declares days for the caller, whoever the body names', async () => {
  unavailability.declare.mockResolvedValue({ id: 3, ...DAYS });
  const res = await request(timeOff).post('/time-off/unavailability').send({ ...DAYS, userId: 9 });
  expect(res.status).toBe(201);
  expect(unavailability.declare).toHaveBeenCalledWith(7, DAYS);
});

it('removes a declaration', async () => {
  const res = await request(timeOff).delete('/time-off/unavailability/3');
  expect(res.body).toEqual({ success: true, data: null });
  expect(unavailability.remove).toHaveBeenCalledWith(3, 7);
});
