/**
 * SSO identity-provider configuration (`sso_providers`) — CRUD.
 *
 * Data an administrator edits, not a deployment secret in `.env`: see the
 * migration's own header for why this is a table and not an env var.
 *
 * The client secret is encrypted with SSO_SECRET_KEY and leaves this service
 * only through `getForSignIn`, for the token exchange. Every other read says
 * whether there is one, never what it is.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { config } from '../config';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../errors';
import { decrypt, encrypt } from '../utils/encryption';
import { RbacService } from './RbacService';

export interface SsoProvider {
  id: number;
  name: string;
  issuer: string;
  clientId: string;
  /** False when none is stored, or the stored one was encrypted with another key. */
  hasClientSecret: boolean;
  authorizationUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  isActive: boolean;
  jitProvisioningEnabled: boolean;
  /** The organization vouches for the addresses, so a token without `email_verified` is accepted. */
  trustsEmails: boolean;
  defaultRoleId: number | null;
  /** The redirect address to register at the identity provider. */
  callbackUrl: string;
  createdAt: string;
  updatedAt: string;
}

/** What the sign-in flow needs, and nothing else may read. */
export interface SsoSignInProvider extends SsoProvider {
  clientSecret: string;
}

/** What an unauthenticated login page may see: enough to render a button. */
export interface SsoProviderPublic {
  id: number;
  name: string;
}

export interface CreateSsoProviderInput {
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  authorizationUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  jitProvisioningEnabled?: boolean;
  trustsEmails?: boolean;
  defaultRoleId?: number | null;
}

export interface UpdateSsoProviderInput {
  name?: string;
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  jwksUrl?: string;
  isActive?: boolean;
  jitProvisioningEnabled?: boolean;
  trustsEmails?: boolean;
  defaultRoleId?: number | null;
}

/**
 * Permissions whose holder can give access to others. A role with one of them
 * is granted by a person, never by a first sign-in.
 */
const PRIVILEGED_PERMISSIONS = ['role.manage', 'user.manage', 'settings.manage'];

/** Where a provider sends the browser back, on the web app's own origin. */
export const ssoCallbackPath = (providerId: number): string => `/api/v1/auth/sso/${providerId}/callback`;

const encryptSecret = (secret: string): string => {
  if (!config.sso.secretKey) {
    throw new AppError(
      'Single sign-on is not available: set SSO_SECRET_KEY on the server, then save the client secret',
      409,
      'SSO_NOT_CONFIGURED'
    );
  }
  return encrypt(secret, config.sso.secretKey);
};

/** The stored secret, or null when there is none that this server can read. */
const readSecret = (row: RowDataPacket): string | null => {
  if (!row.client_secret || !config.sso.secretKey) return null;
  try {
    return decrypt(row.client_secret as string, config.sso.secretKey);
  } catch {
    return null;
  }
};

const mapRow = (row: RowDataPacket): SsoProvider => ({
  id: row.id as number,
  name: row.name as string,
  issuer: row.issuer as string,
  clientId: row.client_id as string,
  hasClientSecret: readSecret(row) !== null,
  authorizationUrl: row.authorization_url as string,
  tokenUrl: row.token_url as string,
  jwksUrl: row.jwks_url as string,
  isActive: Boolean(row.is_active),
  jitProvisioningEnabled: Boolean(row.jit_provisioning_enabled),
  trustsEmails: Boolean(row.trusts_emails),
  defaultRoleId: (row.default_role_id as number | null) ?? null,
  callbackUrl: `${config.cors.origin}${ssoCallbackPath(row.id as number)}`,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

export class SsoProviderService {
  constructor(private pool: Pool) {}

  /** Every provider, for administration. */
  async list(): Promise<SsoProvider[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT * FROM sso_providers ORDER BY name`
    );
    return rows.map(mapRow);
  }

  /** The providers a login page can offer: active, with a secret this server can read. */
  async listPublic(): Promise<SsoProviderPublic[]> {
    return (await this.list())
      .filter((p) => p.isActive && p.hasClientSecret)
      .map(({ id, name }) => ({ id, name }));
  }

  private async findRow(id: number): Promise<RowDataPacket | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT * FROM sso_providers WHERE id = ? LIMIT 1`,
      [id]
    );
    return rows[0];
  }

  async getById(id: number): Promise<SsoProvider | null> {
    const row = await this.findRow(id);
    return row ? mapRow(row) : null;
  }

  /** An active provider with its secret. For the sign-in flow only. */
  async getForSignIn(id: number): Promise<SsoSignInProvider> {
    const row = await this.findRow(id);
    if (!row?.is_active) throw new NotFoundError('SSO provider not found');
    const clientSecret = readSecret(row);
    if (clientSecret === null) {
      throw new AppError(
        'This provider has no client secret the server can read: check SSO_SECRET_KEY and save the secret again',
        409,
        'SSO_NOT_CONFIGURED'
      );
    }
    return { ...mapRow(row), clientSecret };
  }

  private async assertDefaultRole(roleId: number | null | undefined): Promise<void> {
    if (!roleId) return;
    const role = await new RbacService(this.pool).getRoleById(roleId);
    if (role?.permissions?.some((code) => PRIVILEGED_PERMISSIONS.includes(code))) {
      throw new ForbiddenError('The default role cannot be one that manages accounts, roles or settings');
    }
  }

  async create(input: CreateSsoProviderInput): Promise<SsoProvider> {
    await this.assertDefaultRole(input.defaultRoleId);
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO sso_providers
         (name, issuer, client_id, client_secret,
          authorization_url, token_url, jwks_url, jit_provisioning_enabled, trusts_emails, default_role_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.name,
        input.issuer,
        input.clientId,
        encryptSecret(input.clientSecret),
        input.authorizationUrl,
        input.tokenUrl,
        input.jwksUrl,
        input.jitProvisioningEnabled ?? false,
        input.trustsEmails ?? false,
        input.defaultRoleId ?? null,
      ]
    );
    const created = await this.getById(res.insertId);
    if (!created) throw new Error('Failed to create SSO provider');
    return created;
  }

  async update(id: number, patch: UpdateSsoProviderInput): Promise<SsoProvider> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('SSO provider not found');
    const merged: SsoProvider = {
      ...existing,
      name: patch.name ?? existing.name,
      issuer: patch.issuer ?? existing.issuer,
      clientId: patch.clientId ?? existing.clientId,
      authorizationUrl: patch.authorizationUrl ?? existing.authorizationUrl,
      tokenUrl: patch.tokenUrl ?? existing.tokenUrl,
      jwksUrl: patch.jwksUrl ?? existing.jwksUrl,
      isActive: patch.isActive ?? existing.isActive,
      jitProvisioningEnabled: patch.jitProvisioningEnabled ?? existing.jitProvisioningEnabled,
      trustsEmails: patch.trustsEmails ?? existing.trustsEmails,
      defaultRoleId: patch.defaultRoleId !== undefined ? patch.defaultRoleId : existing.defaultRoleId,
    };
    // The secret goes to this address, so whoever changes it must know the secret.
    if (merged.tokenUrl !== existing.tokenUrl && !patch.clientSecret) {
      throw new ValidationError('Enter the client secret again when you change the token URL');
    }
    await this.assertDefaultRole(merged.defaultRoleId);
    await this.pool.execute(
      `UPDATE sso_providers
          SET name = ?, issuer = ?, client_id = ?, client_secret = COALESCE(?, client_secret),
              authorization_url = ?, token_url = ?, jwks_url = ?,
              is_active = ?, jit_provisioning_enabled = ?, trusts_emails = ?, default_role_id = ?
        WHERE id = ?`,
      [
        merged.name,
        merged.issuer,
        merged.clientId,
        patch.clientSecret ? encryptSecret(patch.clientSecret) : null,
        merged.authorizationUrl,
        merged.tokenUrl,
        merged.jwksUrl,
        merged.isActive ? 1 : 0,
        merged.jitProvisioningEnabled ? 1 : 0,
        merged.trustsEmails ? 1 : 0,
        merged.defaultRoleId,
        id,
      ]
    );
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to refresh SSO provider');
    return refreshed;
  }

  async remove(id: number): Promise<void> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('SSO provider not found');
    await this.pool.execute(`DELETE FROM sso_providers WHERE id = ?`, [id]);
  }
}
