/**
 * PasswordTokenService: changing a password, and issuing and spending the one-time links. The SQL runs
 * against a real MySQL, races included, in integration/api.integration.test.ts.
 */

import { createHash } from 'crypto';
import bcrypt from 'bcrypt';
import { config } from '../config';
import { ConflictError, ValidationError } from '../errors';
import { invalidateAuthContext } from '../services/cacheStore';
import { isEmailConfigured } from '../services/MailerService';
import { PasswordTokenService } from '../services/PasswordTokenService';

jest.mock('../services/cacheStore', () => ({ invalidateAuthContext: jest.fn() }));
jest.mock('../services/MailerService', () => ({ isEmailConfigured: jest.fn() }));

const emailConfigured = isEmailConfigured as jest.Mock;
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const TOKEN = 'a'.repeat(64);

/** Answers each statement by what it is; `results` overrides by leading text. */
const makePool = (results: Record<string, unknown> = {}) => {
  const answers: Record<string, unknown> = {
    'SELECT email': [{ email: 'anna@example.com' }],
    'SELECT id': [{ id: 7 }],
    'SELECT password_hash': [{ password_hash: 'current-hash' }],
    'DELETE FROM password_tokens': { affectedRows: 1 },
    ...results,
  };
  const execute = jest.fn(async (sql: string, _params?: unknown[]) => {
    const key = Object.keys(answers).find((start) => sql.startsWith(start));
    return [key ? answers[key] : { affectedRows: 1, insertId: 1 }, null];
  });
  const conn = { execute, beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn() };
  const pool = { execute, getConnection: jest.fn(async () => conn) };
  /** The parameters of the statement that starts with `start`, if it ran. */
  const paramsOf = (start: string) => execute.mock.calls.find(([sql]) => sql.startsWith(start))?.[1];
  return { service: new PasswordTokenService(pool as never), conn, execute, paramsOf };
};

beforeEach(() => {
  jest.spyOn(bcrypt, 'hash').mockResolvedValue('hashed' as never);
});

describe('sendLink', () => {
  it('returns a link on the configured origin, storing only the hash of its token', async () => {
    emailConfigured.mockReturnValue(false);
    const { service, conn, paramsOf } = makePool();

    const link = await service.sendLink(7, 'invitation', conn as never);

    const [base, token] = link!.split('#token=');
    expect(base).toBe(`${config.cors.origin}/set-password`);
    const [userId, hash, expiresAt, handedOver] = paramsOf('INSERT INTO password_tokens') as [number, string, Date, boolean];
    expect(handedOver).toBe(true);
    expect(userId).toBe(7);
    expect(hash).toBe(sha256(token));
    expect(Math.abs(expiresAt.getTime() - Date.now() - config.security.invitationTtlMs)).toBeLessThan(5_000);
  });

  it.each([
    ['without email', false, { 'SELECT email': [] }],
    ['by email', true, { 'INSERT INTO email_outbox': { affectedRows: 0 } }],
  ])('refuses, %s, an account that is deactivated or has no password', async (_how, configured, results) => {
    emailConfigured.mockReturnValue(configured);
    const { service, conn } = makePool(results);
    await expect(service.sendLink(7, 'reset', conn as never)).rejects.toBeInstanceOf(ConflictError);
  });

  it('queues an email and creates no token yet when email is configured', async () => {
    emailConfigured.mockReturnValue(true);
    const { service, conn, paramsOf } = makePool();
    expect(await service.sendLink(7, 'invitation', conn as never)).toBeNull();
    expect(paramsOf('INSERT INTO email_outbox')).toEqual([expect.any(String), 'invitation', 7]);
    expect(paramsOf('INSERT INTO password_tokens')).toBeUndefined();
  });
});

describe('requestReset', () => {
  it('does nothing without email: no link could reach the person', async () => {
    emailConfigured.mockReturnValue(false);
    const { service, execute } = makePool();
    await service.requestReset('anna@example.com');
    expect(execute).not.toHaveBeenCalled();
  });

  it('queues the email and records a request that does not name the address', async () => {
    emailConfigured.mockReturnValue(true);
    const { service, paramsOf } = makePool();
    await service.requestReset('anna@example.com');
    expect(paramsOf('INSERT INTO email_outbox')).toEqual([expect.any(String), 'reset', 'anna@example.com']);
    const audit = JSON.stringify(paramsOf('INSERT INTO audit_logs'));
    expect(audit).toContain('auth.password_reset_requested');
    expect(audit).not.toContain('anna@example.com');
  });
});

describe('composeEmail', () => {
  it('commits a fresh token and writes to the current address', async () => {
    const { service, conn, paramsOf } = makePool();
    const email = await service.composeEmail(7, 'reset');
    expect(email.to).toBe('anna@example.com');
    const token = email.text.match(/#token=([0-9a-f]{64})/)![1];
    const [, hash, expiresAt, handedOver] = paramsOf('INSERT INTO password_tokens') as [number, string, Date, boolean];
    expect(handedOver).toBe(false);
    expect(hash).toBe(sha256(token));
    expect(Math.abs(expiresAt.getTime() - Date.now() - config.security.passwordResetTtlMs)).toBeLessThan(5_000);
    expect(email.text).toContain(expiresAt.toUTCString());
    expect(conn.commit).toHaveBeenCalled();
  });
});

describe('changePassword', () => {
  it('stores the new hash, ends every session and drops an outstanding link', async () => {
    const compare = jest.spyOn(bcrypt, 'compare').mockResolvedValue(true as never);
    const { service, conn, paramsOf } = makePool();
    await service.changePassword(7, 'current', 'new-password');
    expect(compare).toHaveBeenCalledWith('current', 'current-hash');
    expect(paramsOf('UPDATE users')).toEqual(['hashed', 7]);
    expect(paramsOf('UPDATE refresh_tokens')).toEqual([7]);
    expect(paramsOf('DELETE FROM password_tokens')).toEqual([7]);
    expect(conn.commit).toHaveBeenCalled();
    expect(invalidateAuthContext).toHaveBeenCalledWith(7);
    expect(JSON.stringify(paramsOf('INSERT INTO audit_logs'))).toContain('auth.password_changed');
  });

  it.each([
    ['the current password is wrong', {}, ValidationError],
    ['the account has no password', { 'SELECT password_hash': [{ password_hash: null }] }, ConflictError],
  ])('changes nothing when %s', async (_why, results, error) => {
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(false as never);
    const { service, conn, paramsOf } = makePool(results);
    await expect(service.changePassword(7, 'wrong', 'new-password')).rejects.toBeInstanceOf(error);
    expect(conn.rollback).toHaveBeenCalled();
    expect(paramsOf('UPDATE users')).toBeUndefined();
  });
});

describe('setPassword', () => {
  it('spends the token, stores the new hash and ends every session', async () => {
    const { service, conn, paramsOf } = makePool();
    await service.setPassword(TOKEN, 'new-password');
    expect(paramsOf('DELETE FROM password_tokens')).toEqual([sha256(TOKEN), expect.any(Date)]);
    expect(paramsOf('UPDATE users')).toEqual(['hashed', 7]);
    expect(paramsOf('UPDATE refresh_tokens')).toEqual([7]);
    expect(conn.commit).toHaveBeenCalled();
    expect(invalidateAuthContext).toHaveBeenCalledWith(7);
    expect(JSON.stringify(paramsOf('INSERT INTO audit_logs'))).toContain('auth.password_reset_completed');
  });

  it.each([
    ['no active account holds the token', { 'SELECT id': [] }],
    ['the token expired or was just spent', { 'DELETE FROM password_tokens': { affectedRows: 0 } }],
  ])('changes nothing when %s', async (_why, results) => {
    const { service, conn, paramsOf } = makePool(results);
    await expect(service.setPassword(TOKEN, 'new-password')).rejects.toBeInstanceOf(ValidationError);
    expect(conn.rollback).toHaveBeenCalled();
    expect(paramsOf('UPDATE users')).toBeUndefined();
  });
});
