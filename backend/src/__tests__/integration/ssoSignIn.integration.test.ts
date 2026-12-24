/**
 * The whole single sign-on against a real MySQL server and a local stand-in
 * identity provider, which checks the client secret and signs real RS256 tokens.
 *
 * The key client is replaced by a small one that fetches the same key set:
 * `jwks-rsa` depends on an ESM-only package that Jest cannot load.
 *
 * Run with: npm run test:integration
 *
 * @author Luca Ostinelli
 */

const ITEST_DB = `${process.env.ITEST_DB_NAME || 'staff_scheduler_itest'}_sso`;
process.env.DB_NAME = ITEST_DB;
process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import bcrypt from 'bcrypt';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import mysql from 'mysql2/promise';
import request from 'supertest';
import { migrationUpSql } from '../helpers/schema';

type KeyCallback = (err: Error | null, key?: { getPublicKey: () => crypto.KeyObject }) => void;

jest.mock('jwks-rsa', () => ({ jwksUri }: { jwksUri: string }) => ({
  getSigningKey: async (kid: string, callback: KeyCallback) => {
    const { keys } = (await (await fetch(jwksUri)).json()) as { keys: (crypto.JsonWebKey & { kid: string })[] };
    const key = keys.find((k) => k.kid === kid);
    if (!key) return callback(new Error('Unable to find a signing key'));
    callback(null, { getPublicKey: () => crypto.createPublicKey({ key, format: 'jwk' }) });
  },
}));

const CLIENT = { clientId: 'staff-scheduler', clientSecret: 'stand-in-secret' };
const ADMIN = { email: 'sso-admin@example.com', password: 'itest-password-123' };
const signingKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

let admin: mysql.Connection;
let app: Express;
let origin: string;
let closePool: () => Promise<void>;
let idp: http.Server;
/** What the provider says about the person who is signing in. */
let claims: Record<string, unknown>;
let issuer: string;
let browserOfAdmin: ReturnType<typeof request.agent>;
let provider: { id: number; callbackUrl: string };

const idpHandler: http.RequestListener = async (req, res) => {
  const reply = (status: number, body: unknown) =>
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

  if (req.url === '/jwks') {
    return reply(200, { keys: [{ ...signingKey.publicKey.export({ format: 'jwk' }), kid: 'key-1' }] });
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const form = Object.fromEntries(new URLSearchParams(body));
  if (
    form.client_id !== CLIENT.clientId ||
    form.client_secret !== CLIENT.clientSecret ||
    form.redirect_uri !== provider.callbackUrl
  ) {
    return reply(401, { error: 'invalid_client' });
  }
  const idToken = jwt.sign(claims, signingKey.privateKey, {
    algorithm: 'RS256',
    keyid: 'key-1',
    issuer,
    audience: CLIENT.clientId,
    expiresIn: '5m',
  });
  reply(200, { id_token: idToken });
};

const insertUser = async (email: string, isActive = 1): Promise<number> => {
  const [res] = await admin.query<mysql.ResultSetHeader>(
    `INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, ?, 'Sso', 'Itest', ?)`,
    [email, await bcrypt.hash(ADMIN.password, 4), isActive]
  );
  return res.insertId;
};

const configure = async (patch: Record<string, unknown>): Promise<void> => {
  expect((await browserOfAdmin.put(`/api/v1/sso/providers/${provider.id}`).send(patch)).status).toBe(200);
};

/** Signs in as a browser would; `user` is who the new session belongs to, if there is one. */
const signIn = async (person: Record<string, unknown>, returnedState?: string) => {
  const browser = request.agent(app);
  const started = await browser.get(`/api/v1/auth/sso/${provider.id}/login`);
  const asked = new URL(started.headers.location).searchParams;
  expect(asked.get('redirect_uri')).toBe(provider.callbackUrl);

  claims = { sub: `sub-${person.email}`, nonce: asked.get('nonce'), ...person };
  const back = await browser
    .get(new URL(provider.callbackUrl).pathname)
    .query({ code: 'code-1', state: returnedState ?? asked.get('state') });
  const session = await browser.get('/api/v1/auth/verify');
  return { location: back.headers.location, user: session.body.data as { id: number; email: string } | undefined };
};

const linksOf = async (email: string): Promise<number> => {
  const [rows] = await admin.query<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) AS links FROM sso_identities i JOIN users u ON u.id = i.user_id WHERE u.email = ?`,
    [email]
  );
  return Number(rows[0].links);
};

beforeAll(async () => {
  admin = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
  });
  await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${ITEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${ITEST_DB}\``);
  await admin.query(migrationUpSql());
  await admin.query(`UPDATE modules SET is_enabled = TRUE WHERE code = 'sso'`);
  await admin.query(`INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Administrator'`, [
    await insertUser(ADMIN.email),
  ]);

  // Loaded only now, with DB_NAME already pointing at the throwaway database.
  const { database } = require('../../config/database');
  const { buildApp } = require('../../app');
  origin = require('../../config').config.cors.origin;
  app = buildApp(database.getPool(), { silent: true });
  closePool = () => database.close();

  idp = http.createServer(idpHandler);
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

  browserOfAdmin = request.agent(app);
  expect((await browserOfAdmin.post('/api/v1/auth/login').send(ADMIN)).status).toBe(200);
  const created = await browserOfAdmin.post('/api/v1/sso/providers').send({
    name: 'Stand-in',
    issuer,
    ...CLIENT,
    authorizationUrl: `${issuer}/authorize`,
    tokenUrl: `${issuer}/token`,
    jwksUrl: `${issuer}/jwks`,
  });
  expect(created.status).toBe(201);
  provider = created.body.data;
}, 90_000);

beforeEach(() => configure({ jitProvisioningEnabled: false, trustsEmails: false, defaultRoleId: null }));

afterAll(async () => {
  if (idp) await new Promise((resolve) => idp.close(resolve));
  if (closePool) await closePool();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
    await admin.end();
  }
}, 30_000);

describe('the client secret (#976)', () => {
  it('is in no response and not readable in the database', async () => {
    const responses = [
      await browserOfAdmin.get('/api/v1/sso/providers'),
      await browserOfAdmin.get(`/api/v1/sso/providers/${provider.id}`),
      await request(app).get('/api/v1/auth/sso/providers'),
    ];
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.text).toContain('Stand-in');
      expect(res.text).not.toContain(CLIENT.clientSecret);
    }
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT client_secret FROM sso_providers');
    expect(rows[0].client_secret).not.toContain(CLIENT.clientSecret);
  });
});

describe('single sign-on, from the button to the session (#886)', () => {
  it('creates an account with the default role for a new person, and finds it the next time', async () => {
    const [[role]] = await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM roles WHERE name = 'Employee'`);
    await configure({ jitProvisioningEnabled: true, defaultRoleId: role.id });
    const person = { email: 'new-person@example.com', email_verified: true, given_name: 'New', family_name: 'Person' };

    const first = await signIn(person);
    expect(first.location).toBe(origin);
    expect(first.user).toMatchObject({ email: person.email, firstName: 'New', lastName: 'Person' });
    const [roles] = await admin.query<mysql.RowDataPacket[]>('SELECT role_id FROM user_roles WHERE user_id = ?', [
      first.user!.id,
    ]);
    expect(roles.map((r) => r.role_id)).toEqual([role.id]);

    expect((await signIn(person)).user?.id).toBe(first.user!.id);
    expect(await linksOf(person.email)).toBe(1);
  });

  it('links a person who already has an account', async () => {
    const id = await insertUser('existing@example.com');
    const result = await signIn({ email: 'existing@example.com', email_verified: true });
    expect(result).toMatchObject({ location: origin, user: { id } });
    expect(await linksOf('existing@example.com')).toBe(1);
  });

  it('accepts a token that says nothing about the address only from a trusted provider (#1199)', async () => {
    const id = await insertUser('entra@example.com');
    const person = { email: 'entra@example.com' };

    expect(await signIn(person)).toEqual({ location: `${origin}/login?ssoError=SSO_EMAIL_UNVERIFIED`, user: undefined });
    expect(await linksOf(person.email)).toBe(0);

    await configure({ trustsEmails: true });
    expect(await signIn({ ...person, email_verified: false })).toMatchObject({ user: undefined });
    expect(await signIn(person)).toMatchObject({ location: origin, user: { id } });
  });
});

describe('a sign-in that fails returns to the login page without a session (#1181)', () => {
  const refused = (code: string) => ({ location: `${origin}/login?ssoError=${code}`, user: undefined });

  it('for an unverified address', async () => {
    await insertUser('unverified@example.com');
    expect(await signIn({ email: 'unverified@example.com', email_verified: false })).toEqual(
      refused('SSO_EMAIL_UNVERIFIED')
    );
    expect(await linksOf('unverified@example.com')).toBe(0);
  });

  it('for a state that is not the one it was given', async () => {
    await insertUser('state@example.com');
    expect(await signIn({ email: 'state@example.com', email_verified: true }, 'another-state')).toEqual(
      refused('SSO_STATE_MISMATCH')
    );
    expect(await linksOf('state@example.com')).toBe(0);
  });

  it('for a person without an account', async () => {
    expect(await signIn({ email: 'nobody@example.com', email_verified: true })).toEqual(refused('SSO_NO_ACCOUNT'));
  });

  it('for an account that is not active', async () => {
    await insertUser('inactive@example.com', 0);
    expect(await signIn({ email: 'inactive@example.com', email_verified: true })).toEqual(
      refused('SSO_ACCOUNT_INACTIVE')
    );
  });

  it('for an account with a second factor', async () => {
    const id = await insertUser('two-factor@example.com');
    await admin.query(`INSERT INTO two_factor_methods (user_id, method_type, enabled) VALUES (?, 'totp', 1)`, [id]);
    expect(await signIn({ email: 'two-factor@example.com', email_verified: true })).toEqual(refused('SSO_TWO_FACTOR'));
  });

  it('for a token issued to another attempt', async () => {
    await insertUser('nonce@example.com');
    expect(await signIn({ email: 'nonce@example.com', email_verified: true, nonce: 'another-nonce' })).toEqual(
      refused('CONFLICT')
    );
  });
});
