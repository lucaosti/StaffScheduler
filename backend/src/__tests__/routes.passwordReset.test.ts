/** The password endpoints: what they answer, and when they throttle. */

import express from 'express';
import request from 'supertest';
import { ValidationError } from '../errors';
import { errorHandler } from '../middleware/errorHandler';
import { createAuthRouter } from '../routes/auth';
import { PasswordTokenService } from '../services/PasswordTokenService';
import { RefreshTokenService } from '../services/RefreshTokenService';
import { UserService } from '../services/UserService';

jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: 7 };
    next();
  },
}));

const REQUEST = '/auth/password-reset/request';
const CONFIRM = '/auth/password-reset/confirm';

const app = express();
app.use(express.json());
app.use('/auth', createAuthRouter({} as never));
app.use(errorHandler);

let requestReset: jest.SpyInstance;
let setPassword: jest.SpyInstance;
beforeEach(() => {
  requestReset = jest.spyOn(PasswordTokenService.prototype, 'requestReset').mockResolvedValue();
  setPassword = jest.spyOn(PasswordTokenService.prototype, 'setPassword').mockResolvedValue();
});

describe('POST /auth/password-reset/request', () => {
  it('answers before the lookup finishes, so timing tells nothing', async () => {
    requestReset.mockReturnValue(new Promise(() => undefined));
    const res = await request(app).post(REQUEST).send({ email: 'slow@example.com' });
    expect(res.status).toBe(200);
    expect(requestReset).toHaveBeenCalledWith('slow@example.com');
  });

  it('answers the same when the lookup fails', async () => {
    const ok = await request(app).post(REQUEST).send({ email: 'fine@example.com' });
    requestReset.mockRejectedValue(new Error('db down'));
    const failed = await request(app).post(REQUEST).send({ email: 'broken@example.com' });
    expect(failed.status).toBe(200);
    expect(failed.text).toBe(ok.text);
  });

  it('refuses a malformed address', async () => {
    expect((await request(app).post(REQUEST).send({ email: 'nope' })).status).toBe(400);
    expect(requestReset).not.toHaveBeenCalled();
  });

  it('throttles one address whatever its case, and no other', async () => {
    const send = (email: string) => request(app).post(REQUEST).send({ email });
    for (let i = 0; i < 5; i++) expect((await send('busy@example.com')).status).toBe(200);
    const refused = await send('BUSY@example.com');
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect((await send('other@example.com')).status).toBe(200);
  });
});

describe('POST /auth/password', () => {
  const body = { currentPassword: 'current', newPassword: 'long-enough' };
  let changePassword: jest.SpyInstance;
  beforeEach(() => {
    changePassword = jest.spyOn(PasswordTokenService.prototype, 'changePassword').mockReset().mockResolvedValue();
    jest.spyOn(UserService.prototype, 'getUserById').mockResolvedValue({ id: 7, tokenVersion: 2 } as never);
    jest.spyOn(RefreshTokenService.prototype, 'issue').mockResolvedValue({ token: 'fresh' } as never);
  });

  it('changes the caller\'s password and renews this session, tokens in cookies only', async () => {
    const res = await request(app).post('/auth/password').send(body);
    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
    expect(changePassword).toHaveBeenCalledWith(7, 'current', 'long-enough');
    expect(res.headers['set-cookie']).toHaveLength(2);
  });

  it('gives a native client its new tokens in the body too', async () => {
    const res = await request(app).post('/auth/password').set('X-Client-Type', 'mobile').send(body);
    expect(res.body.data).toEqual({ accessToken: expect.any(String), refreshToken: 'fresh' });
  });

  it.each([
    ['a wrong current password', body, new ValidationError('no')],
    ['a new password that is too short', { ...body, newPassword: 'short' }, null],
    ['a missing current password', { newPassword: 'long-enough' }, null],
  ])('answers 400, with no new session, to %s', async (_what, sent, error) => {
    if (error) changePassword.mockRejectedValue(error);
    const res = await request(app).post('/auth/password').send(sent);
    expect(res.status).toBe(400);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('POST /auth/password-reset/confirm', () => {
  it('sets the password and issues no session', async () => {
    const res = await request(app).post(CONFIRM).send({ token: 't', password: 'long-enough' });
    expect(res.status).toBe(200);
    expect(setPassword).toHaveBeenCalledWith('t', 'long-enough');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('renders a refused token as 400', async () => {
    setPassword.mockRejectedValue(new ValidationError('no'));
    expect((await request(app).post(CONFIRM).send({ token: 't', password: 'long-enough' })).status).toBe(400);
  });

  it('holds the password to the rule account creation uses', async () => {
    expect((await request(app).post(CONFIRM).send({ token: 't', password: 'short' })).status).toBe(400);
    expect(setPassword).not.toHaveBeenCalled();
  });
});
