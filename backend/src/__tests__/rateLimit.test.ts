/**
 * Which counter a request is charged to (#1329): a person has one of their own,
 * and a token that cannot be trusted is worth nothing.
 *
 * @author Luca Ostinelli
 */

import jwt from 'jsonwebtoken';
import { Request } from 'express';
import { config } from '../config';
import { rateLimitKey } from '../middleware/rateLimit';

const req = (over: Partial<Request> = {}): Request =>
  ({ ip: '203.0.113.7', headers: {}, cookies: {}, ...over }) as Request;

const signed = (payload: object, secret = config.jwt.secret, expiresIn = 900) =>
  jwt.sign(payload, secret, { expiresIn });

const ADDRESS = 'ip:203.0.113.7';

describe('rateLimitKey', () => {
  it('gives two people behind one address a budget each', () => {
    expect(rateLimitKey(req({ cookies: { token: signed({ userId: 5 }) } }))).toBe('user:5');
    expect(rateLimitKey(req({ cookies: { token: signed({ userId: 6 }) } }))).toBe('user:6');
  });

  it('reads a Bearer token as well as the cookie', () => {
    expect(rateLimitKey(req({ headers: { authorization: `Bearer ${signed({ userId: 5 })}` } }))).toBe('user:5');
  });

  it.each([
    ['no token', undefined],
    ['a wrong signature', signed({ userId: 5 }, 'not-the-secret')],
    ['an expired token', signed({ userId: 5 }, config.jwt.secret, -10)],
    ['something that is not a token', 'garbage'],
    ['a token without a user', signed({ sub: 'x' })],
  ])('charges the address for %s', (_case, token) => {
    expect(rateLimitKey(req({ cookies: { token } }))).toBe(ADDRESS);
  });
});
