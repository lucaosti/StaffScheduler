/**
 * SsoProviderService unit tests.
 */

import { SsoProviderService } from '../services/SsoProviderService';
import { config } from '../config';
import { ForbiddenError, NotFoundError, ValidationError } from '../errors';
import { decrypt, encrypt } from '../utils/encryption';

type Tuple = [unknown, unknown];

const KEY = config.sso.secretKey!;
const storedSecret = encrypt('secret-abc', KEY);

afterEach(() => {
  config.sso.secretKey = KEY;
});

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as never, execute };
};

const input = {
  name: 'Company Google Workspace',
  issuer: 'https://accounts.google.com',
  clientId: 'client-123',
  clientSecret: 'secret-abc',
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
};

const providerRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'Company Google Workspace',
  issuer: 'https://accounts.google.com',
  client_id: 'client-123',
  client_secret: storedSecret,
  authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_url: 'https://oauth2.googleapis.com/token',
  jwks_url: 'https://www.googleapis.com/oauth2/v3/certs',
  is_active: 1,
  jit_provisioning_enabled: 0,
  trusts_emails: 0,
  default_role_id: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('SsoProviderService.list', () => {
  it('says that there is a client secret without giving it', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[providerRow()], null] as Tuple);
    const [provider] = await new SsoProviderService(pool).list();
    expect(provider).toMatchObject({ hasClientSecret: true, jitProvisioningEnabled: false });
    expect(provider).not.toHaveProperty('clientSecret');
  });

  it('gives the callback address on the configured origin (#1199)', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[providerRow({ id: 7 })], null] as Tuple);
    const [provider] = await new SsoProviderService(pool).list();
    expect(provider.callbackUrl).toBe(`${config.cors.origin}/api/v1/auth/sso/7/callback`);
  });

  it.each([
    ['none is stored', null],
    ['it was encrypted with another key', encrypt('secret-abc', Buffer.alloc(32, 9))],
  ])('reports a missing secret when %s', async (_case, secret) => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[providerRow({ client_secret: secret })], null] as Tuple);
    expect((await new SsoProviderService(pool).list())[0].hasClientSecret).toBe(false);
  });
});

describe('SsoProviderService.listPublic', () => {
  it('offers only the providers that can sign somebody in, by id and name', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [providerRow(), providerRow({ id: 2, is_active: 0 }), providerRow({ id: 3, client_secret: null })],
      null,
    ] as Tuple);
    expect(await new SsoProviderService(pool).listPublic()).toEqual([{ id: 1, name: 'Company Google Workspace' }]);
  });

  it('offers none when the server has no key', async () => {
    config.sso.secretKey = null;
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[providerRow()], null] as Tuple);
    expect(await new SsoProviderService(pool).listPublic()).toEqual([]);
  });
});

describe('SsoProviderService.getForSignIn', () => {
  const read = (rows: unknown[]) => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([rows, null] as Tuple);
    return new SsoProviderService(pool).getForSignIn(1);
  };

  it('gives the stored secret back in plain text', async () => {
    expect((await read([providerRow()])).clientSecret).toBe('secret-abc');
  });

  it('refuses an unknown provider and one that is off', async () => {
    await expect(read([])).rejects.toBeInstanceOf(NotFoundError);
    await expect(read([providerRow({ is_active: 0 })])).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses to start without a key, and names the setting', async () => {
    config.sso.secretKey = null;
    await expect(read([providerRow()])).rejects.toMatchObject({
      code: 'SSO_NOT_CONFIGURED',
      message: expect.stringContaining('SSO_SECRET_KEY'),
    });
  });
});

describe('SsoProviderService.getById', () => {
  it('returns null for an unknown id', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    expect(await new SsoProviderService(pool).getById(99)).toBeNull();
  });
});

describe('SsoProviderService.create', () => {
  it('inserts and re-reads the created provider', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 5 }, null] as Tuple)
      .mockResolvedValueOnce([[providerRow({ id: 5 })], null] as Tuple);

    const created = await new SsoProviderService(pool).create(input);

    expect(created.id).toBe(5);
    const [, params] = execute.mock.calls[0];
    expect(params).not.toContain('secret-abc');
    expect(decrypt(params[3], KEY)).toBe('secret-abc');
    // jitProvisioningEnabled defaults to false, never assumed true.
    expect(params[7]).toBe(false);
    // Nor is an address trusted that the provider did not verify.
    expect(params[8]).toBe(false);
  });

  it('stores nothing when the server has no key', async () => {
    config.sso.secretKey = null;
    const { pool, execute } = makePool();
    await expect(new SsoProviderService(pool).create(input)).rejects.toMatchObject({
      code: 'SSO_NOT_CONFIGURED',
      message: expect.stringContaining('SSO_SECRET_KEY'),
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a default role that manages access', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 1, perm_codes: 'schedule.read,settings.manage' }], null] as Tuple);
    await expect(new SsoProviderService(pool).create({ ...input, defaultRoleId: 1 })).rejects.toBeInstanceOf(
      ForbiddenError
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('throws if the row cannot be re-read right after insert (defensive guard)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 5 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await expect(new SsoProviderService(pool).create(input)).rejects.toThrow(/Failed to create SSO provider/);
  });
});

describe('SsoProviderService.update', () => {
  it('throws NotFoundError for an unknown id', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(new SsoProviderService(pool).update(99, { name: 'x' })).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it('keeps existing values for fields the patch omits', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[providerRow()], null] as Tuple) // current
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[providerRow({ name: 'Renamed' })], null] as Tuple);

    await new SsoProviderService(pool).update(1, { name: 'Renamed' });

    const [, params] = execute.mock.calls[1];
    expect(params[0]).toBe('Renamed');
    // issuer unchanged
    expect(params[1]).toBe('https://accounts.google.com');
    // no new secret: the statement keeps the stored one
    expect(params[3]).toBeNull();
  });

  it('asks for the secret again when the token URL changes', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[providerRow()], null] as Tuple);
    await expect(
      new SsoProviderService(pool).update(1, { tokenUrl: 'https://elsewhere.example.com/token' })
    ).rejects.toBeInstanceOf(ValidationError);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('replaces the secret when one is given', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[providerRow({ client_secret: null })], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[providerRow()], null] as Tuple);
    await new SsoProviderService(pool).update(1, { clientSecret: 'secret-new' });
    expect(decrypt(execute.mock.calls[1][1][3], KEY)).toBe('secret-new');
  });

  it('throws if the row cannot be re-read right after update (defensive guard)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[providerRow()], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await expect(new SsoProviderService(pool).update(1, { name: 'x' })).rejects.toThrow(
      /Failed to refresh SSO provider/
    );
  });

  it('can clear defaultRoleId back to null explicitly', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[providerRow({ default_role_id: 3 })], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[providerRow({ default_role_id: null })], null] as Tuple);

    await new SsoProviderService(pool).update(1, { defaultRoleId: null });

    const [, params] = execute.mock.calls[1];
    expect(params[10]).toBeNull();
  });
});

describe('SsoProviderService.remove', () => {
  it('throws NotFoundError for an unknown id', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(new SsoProviderService(pool).remove(99)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('deletes an existing provider', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[providerRow()], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple);
    await new SsoProviderService(pool).remove(1);
    expect(execute.mock.calls[1][0]).toMatch(/DELETE FROM sso_providers/);
  });
});
