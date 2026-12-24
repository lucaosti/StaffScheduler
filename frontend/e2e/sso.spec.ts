/**
 * An administrator sets up an identity provider in Settings, and a person signs
 * in with it (#886). The provider is a server of this spec that follows OpenID
 * Connect: it sends the browser back with a code, and gives a signed token only
 * to whoever knows the client secret.
 *
 * @author Luca Ostinelli
 */

import { generateKeyPairSync, randomUUID, sign } from 'crypto';
import { expect, test } from '@playwright/test';
import { adminPage, newAccountPage } from './helpers';
import { startOutsideServer } from './outsideServer';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

const CLIENT = { id: 'staff-scheduler', secret: 'e2e-client-secret' };

/** The provider signs in whoever `person` holds at the time. */
async function startProvider(person: { sub: string; email: string }) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const nonces = new Map<string, string>();
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

  const server = await startOutsideServer(({ url, body }, response) => {
    const json = (status: number, value: object) =>
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));

    if (url.pathname === '/authorize') {
      const code = randomUUID();
      nonces.set(code, url.searchParams.get('nonce')!);
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state')!);
      response.writeHead(302, { Location: back.toString() }).end();
    } else if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      const nonce = nonces.get(form.get('code') ?? '');
      if (!nonce || form.get('client_secret') !== CLIENT.secret) {
        json(400, { error: 'invalid_grant' });
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = { ...person, email_verified: true, nonce, iss: server.origin, aud: CLIENT.id, iat: now, exp: now + 300 };
      const unsigned = `${part({ alg: 'RS256', kid: 'e2e' })}.${part(claims)}`;
      json(200, { id_token: `${unsigned}.${sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url')}` });
    } else {
      json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e2e', use: 'sig', alg: 'RS256' }] });
    }
  });
  return server;
}

test('a person signs in with the provider that an administrator set up', async ({ browser }) => {
  test.slow();
  const name = `E2E provider ${Date.now().toString(36)}`;
  const { page: created, account } = await newAccountPage(browser, 'Employee');
  await created.context().close();
  const person = { sub: randomUUID(), email: account.email };
  const provider = await startProvider(person);

  const admin = await adminPage(browser);
  await admin.goto('/settings');
  await admin.getByRole('button', { name: 'Single Sign-On' }).click();
  await admin.getByRole('button', { name: 'Add provider' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Add identity provider' });
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Issuer').fill(provider.origin);
  await dialog.getByLabel('Client ID').fill(CLIENT.id);
  await dialog.getByLabel('Client secret').fill(CLIENT.secret);
  await dialog.getByLabel('Authorization URL').fill(`${provider.origin}/authorize`);
  await dialog.getByLabel('Token URL').fill(`${provider.origin}/token`);
  await dialog.getByLabel('Signing keys URL (JWKS)').fill(`${provider.origin}/keys`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(admin.getByRole('row').filter({ hasText: name })).toContainText('Active');

  const page = await (await browser.newContext()).newPage();
  const signIn = page.getByRole('link', { name: `Sign in with ${name}` });

  await test.step('they reach the app, and are still signed in after a reload', async () => {
    await page.goto('/login');
    await signIn.click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.reload();
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    const me = await page.request.get('/api/v1/auth/verify');
    expect((await me.json()).data.email).toBe(account.email);
  });

  await test.step('somebody without an account is told so', async () => {
    await page.context().clearCookies();
    Object.assign(person, { sub: randomUUID(), email: `nobody-${Date.now()}@example.invalid` });
    await page.goto('/login');
    await signIn.click();
    await expect(page.getByText('There is no account for you here yet.')).toBeVisible();
  });

  await test.step('a deleted provider is not offered', async () => {
    await admin.getByRole('button', { name: `Delete ${name}` }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(admin.getByRole('row').filter({ hasText: name })).toHaveCount(0);
    const offered = page.waitForResponse((response) => response.url().endsWith('/auth/sso/providers'));
    await page.goto('/login');
    const names = (await (await offered).json()).data.map((option: { name: string }) => option.name);
    expect(names).not.toContain(name);
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(signIn).toHaveCount(0);
  });

  await Promise.all([page.context().close(), admin.context().close()]);
  provider.stop();
});
