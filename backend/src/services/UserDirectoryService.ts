/**
 * User directory service (F22).
 *
 * Two responsibilities:
 *   1. CRUD over the `user_custom_fields` table so admins can extend user
 *      profiles with arbitrary key/value pairs without schema changes.
 *   2. vCard import / export so the directory plays nicely with phone
 *      address books.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { usingConnection } from '../utils/transaction';
import { logger } from '../config/logger';
import { buildVcfFile, parseVcf, VCard } from '../utils/vcard';
import { InvitationLink, PasswordTokenService } from './PasswordTokenService';
import {
  EmployeeFieldPolicyService,
  FieldPolicy,
  accountViolations,
  assertPolicies,
  customFieldViolations,
  describeViolations,
} from './EmployeeFieldPolicyService';
import { UserAuthorityService } from './access/UserAuthorityService';
import { User } from '../types';

interface CustomField {
  key: string;
  value: string;
  isPublic: boolean;
}

interface DirectoryProfile {
  id: number;
  email: string;
  firstName: string;
  lastName: string;
  roles: string[];
  employeeId: string | null;
  phone: string | null;
  position: string | null;
  fields: CustomField[];
}

const mapField = (row: RowDataPacket): CustomField => ({
  key: row.field_key as string,
  value: (row.field_value as string) ?? '',
  isPublic: Boolean(row.is_public),
});

/** Role names a card grants through its comma-separated X-ROLE field. */
const roleNamesOf = (card: VCard): string[] =>
  (card.extra?.['X-ROLE'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

/** The account a card describes, and the custom fields it carries in its other X- lines. */
const accountOf = (card: VCard) => ({
  email: card.email,
  firstName: card.givenName ?? card.fn.split(/\s+/)[0] ?? '',
  lastName: card.familyName ?? card.fn.split(/\s+/).slice(1).join(' ') ?? '',
  employeeId: card.extra?.['X-EMPLOYEE-ID'] ?? null,
  phone: card.phone ?? null,
  position: card.title ?? null,
});

const customFieldsOf = (card: VCard): Record<string, string> =>
  Object.fromEntries(
    Object.entries(card.extra ?? {})
      .filter(([k]) => k !== 'X-EMPLOYEE-ID' && k !== 'X-ROLE')
      .map(([k, v]) => [k.replace(/^X-/, '').toLowerCase(), v])
  );

/** Why the field policies refuse a card; empty when they do not. */
const refusalOf = (card: VCard, policies: FieldPolicy[], actor: User): string =>
  describeViolations([
    ...accountViolations(accountOf(card), policies, actor),
    ...customFieldViolations(customFieldsOf(card), policies, actor),
  ]);

export class UserDirectoryService {
  private readonly fieldPolicies: EmployeeFieldPolicyService;

  constructor(private pool: Pool) {
    this.fieldPolicies = new EmployeeFieldPolicyService(pool);
  }

  async getProfile(userId: number): Promise<DirectoryProfile | null> {
    const [userRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, email, first_name, last_name, employee_id, phone, position
         FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );
    if (userRows.length === 0) return null;
    const u = userRows[0];

    const [roleRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id
        WHERE ur.user_id = ? ORDER BY r.name`,
      [userId]
    );

    const [fieldRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT field_key, field_value, is_public
         FROM user_custom_fields
        WHERE user_id = ?
        ORDER BY field_key`,
      [userId]
    );

    return {
      id: u.id as number,
      email: u.email as string,
      firstName: u.first_name as string,
      lastName: u.last_name as string,
      roles: roleRows.map((r: any) => r.name as string),
      employeeId: (u.employee_id as string | null) ?? null,
      phone: (u.phone as string | null) ?? null,
      position: (u.position as string | null) ?? null,
      fields: fieldRows.map(mapField),
    };
  }

  /** Bulk upserts fields for a user. Replaces values for keys that match. */
  async setFields(
    userId: number,
    fields: Array<{ key: string; value: string; isPublic?: boolean }>,
    actor: User
  ): Promise<void> {
    if (fields.length === 0) return;
    await this.assertMayWrite(userId, fields.map((f) => ({ ...f, isPublic: f.isPublic ?? true })), actor);
    return usingConnection(this.pool, async (conn) => {
      try {
        await conn.beginTransaction();
        for (const f of fields) {
          await conn.execute<ResultSetHeader>(
            `INSERT INTO user_custom_fields (user_id, field_key, field_value, is_public)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               field_value = VALUES(field_value),
               is_public = VALUES(is_public)`,
            [userId, f.key, f.value, f.isPublic ?? true ? 1 : 0]
          );
        }
        await conn.commit();
        logger.info(`Custom fields upserted for user ${userId}: ${fields.length} keys`);
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    });
  }

  /** Applies the field policies; showing a value to others, or hiding it, changes the field too. */
  private async assertMayWrite(
    userId: number,
    fields: Array<{ key: string; value: string | null; isPublic?: boolean }>,
    actor: User
  ): Promise<void> {
    const policies = await this.fieldPolicies.list();
    if (policies.length === 0) return;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT field_key, field_value, is_public FROM user_custom_fields WHERE user_id = ?',
      [userId]
    );
    const visibility = new Map(fields.map((f) => [f.key.toLowerCase(), f.isPublic]));
    const stored = rows.map(mapField)
      .filter((f) => (visibility.get(f.key.toLowerCase()) ?? f.isPublic) === f.isPublic)
      .map((f) => [f.key.toLowerCase(), f.value]);
    assertPolicies(
      customFieldViolations(
        Object.fromEntries(fields.map((f) => [f.key.toLowerCase(), f.value])),
        policies,
        actor,
        Object.fromEntries(stored)
      )
    );
  }

  async removeField(userId: number, key: string, actor: User): Promise<boolean> {
    await this.assertMayWrite(userId, [{ key, value: null }], actor);
    const [res] = await this.pool.execute<ResultSetHeader>(
      `DELETE FROM user_custom_fields WHERE user_id = ? AND field_key = ?`,
      [userId, key]
    );
    return res.affectedRows > 0;
  }

  /** Builds a single VCard object from a directory profile. */
  buildCard(profile: DirectoryProfile): VCard {
    const card: VCard = {
      fn: `${profile.firstName} ${profile.lastName}`.trim(),
      givenName: profile.firstName,
      familyName: profile.lastName,
      email: profile.email,
      phone: profile.phone ?? undefined,
      title: profile.position ?? undefined,
      org: 'Staff Scheduler',
    };
    const extra: Record<string, string> = {};
    if (profile.employeeId) extra['X-EMPLOYEE-ID'] = profile.employeeId;
    if (profile.roles.length > 0) extra['X-ROLE'] = profile.roles.join(', ');
    for (const f of profile.fields.filter((f) => f.isPublic)) {
      const k = `X-${f.key.toUpperCase().replace(/[^A-Z0-9]/g, '-')}`;
      extra[k] = f.value;
    }
    if (Object.keys(extra).length > 0) card.extra = extra;
    return card;
  }

  async exportVcf(userIds: number[]): Promise<string> {
    const cards: VCard[] = [];
    for (const id of userIds) {
      const profile = await this.getProfile(id);
      if (profile) cards.push(this.buildCard(profile));
    }
    return buildVcfFile(cards);
  }

  /**
   * Imports vCards as new users. Existing emails, and cards the field policies
   * refuse, are skipped (returned as errors). Everyone created belongs to
   * `orgUnitId`. Custom fields prefixed with X- are stored as
   * user_custom_fields rows. With `sendInvitations`, `invitationLinks` holds
   * the links that could not be emailed.
   */
  async importVcf(
    vcfText: string,
    options: { orgUnitId: number; defaultPasswordHash: string; sendInvitations?: boolean; createdBy: number; actor: User }
  ): Promise<{
    inserted: number;
    skipped: Array<{ email: string; reason: string }>;
    invitationLinks: InvitationLink[];
  }> {
    const cards = parseVcf(vcfText);
    // X-ROLE grants roles by name: the whole file is held to the
    // anti-escalation rule before any card is written (#809).
    await new UserAuthorityService(this.pool, 'user.manage').assertCanAssignRoleNames(
      options.actor,
      cards.flatMap((card) => roleNamesOf(card))
    );
    const policies = await this.fieldPolicies.list();
    let inserted = 0;
    const skipped: Array<{ email: string; reason: string }> = [];
    const invitations = new PasswordTokenService(this.pool);
    const invitationLinks: InvitationLink[] = [];

    for (const card of cards) {
      if (!card.email) {
        skipped.push({ email: card.fn || '(unknown)', reason: 'missing email' });
        continue;
      }
      const conn = await this.pool.getConnection();
      try {
        await conn.beginTransaction();
        const [existing] = await conn.execute<RowDataPacket[]>(
          `SELECT id FROM users WHERE email = ? LIMIT 1`,
          [card.email]
        );
        if (existing.length > 0) {
          await conn.rollback();
          skipped.push({ email: card.email, reason: 'email already exists' });
          continue;
        }
        const refusal = refusalOf(card, policies, options.actor);
        if (refusal) {
          await conn.rollback();
          skipped.push({ email: card.email, reason: refusal });
          continue;
        }
        const account = accountOf(card);
        const [userRes] = await conn.execute<ResultSetHeader>(
          `INSERT INTO users (email, password_hash, first_name, last_name,
                              employee_id, phone, position, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            card.email,
            options.defaultPasswordHash,
            account.firstName,
            account.lastName,
            account.employeeId,
            account.phone,
            account.position,
          ]
        );
        const userId = userRes.insertId;

        // Assign roles referenced by name in the X-ROLE field (comma-separated).
        // Unknown role names are ignored; the user is still created.
        for (const roleName of roleNamesOf(card)) {
          await conn.execute(
            `INSERT IGNORE INTO user_roles (user_id, role_id, scope_org_unit_id)
             SELECT ?, id, NULL FROM roles WHERE name = ?`,
            [userId, roleName]
          );
        }
        for (const [key, value] of Object.entries(customFieldsOf(card))) {
          await conn.execute(
            `INSERT INTO user_custom_fields (user_id, field_key, field_value, is_public)
             VALUES (?, ?, ?, 1)`,
            [userId, key, value]
          );
        }
        await conn.execute(
          'INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)',
          [userId, options.orgUnitId]
        );
        const link = options.sendInvitations ? await invitations.sendLink(userId, 'invitation', conn) : null;
        await conn.commit();
        inserted++;
        if (link) invitationLinks.push({ email: card.email, link });
      } catch (err) {
        await conn.rollback();
        skipped.push({
          email: card.email,
          reason: (err as Error).message,
        });
      } finally {
        conn.release();
      }
    }
    logger.info(`vCard import: inserted=${inserted} skipped=${skipped.length}`);
    return { inserted, skipped, invitationLinks };
  }

  /**
   * Dry run for `importVcf`: reports what each card WOULD do without writing
   * anything, so the caller sees a preview before committing to a bulk write
   * whose only alternative feedback is a total count. Mirrors `importVcf`'s
   * actual decision exactly — including that a duplicate later in the SAME
   * file is treated the same as a duplicate already in the database, since
   * that is what really happens once the first card of the pair commits.
   */
  async previewImportVcf(
    vcfText: string,
    actor: User
  ): Promise<{ rows: Array<{ email: string; name: string; outcome: 'create' | 'skip'; reason?: string }> }> {
    const cards = parseVcf(vcfText);
    const emails = cards.map((c) => c.email).filter((e): e is string => Boolean(e));
    const policies = await this.fieldPolicies.list();
    const existing = new Set<string>();
    if (emails.length > 0) {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT email FROM users WHERE email IN (${emails.map(() => '?').join(',')})`,
        emails
      );
      rows.forEach((r) => existing.add(r.email as string));
    }

    return {
      rows: cards.map((card) => {
        const name = card.fn || [card.givenName, card.familyName].filter(Boolean).join(' ') || '(unknown)';
        if (!card.email) return { email: '', name, outcome: 'skip' as const, reason: 'missing email' };
        if (existing.has(card.email)) {
          return { email: card.email, name, outcome: 'skip' as const, reason: 'email already exists' };
        }
        const refusal = refusalOf(card, policies, actor);
        if (refusal) return { email: card.email, name, outcome: 'skip' as const, reason: refusal };
        existing.add(card.email);
        return { email: card.email, name, outcome: 'create' as const };
      }),
    };
  }
}
