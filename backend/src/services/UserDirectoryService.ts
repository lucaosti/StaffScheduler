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
import { commit, usingConnection } from '../utils/transaction';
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
import { RbacService, grantRoles } from './RbacService';
import { UserAuthorityService } from './access/UserAuthorityService';
import { toAppError } from '../errors';
import { createUserBody, directoryFieldsBody } from '../schemas';
import { User } from '../types';
import { firstProblem } from '../utils/firstProblem';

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

const accountOf = (card: VCard) => ({
  email: card.email,
  firstName: card.givenName ?? card.fn.split(/\s+/)[0],
  lastName: card.familyName ?? card.fn.split(/\s+/).slice(1).join(' '),
  employeeId: card.extra?.['X-EMPLOYEE-ID'],
  phone: card.phone,
  position: card.title,
});

/** The X- fields without a meaning of their own, as private directory fields. */
const customFieldsOf = (card: VCard): CustomField[] =>
  Object.entries(card.extra ?? {})
    .filter(([name]) => name !== 'X-EMPLOYEE-ID' && name !== 'X-ROLE')
    .map(([name, value]) => ({ key: name.replace(/^X-/, '').toLowerCase(), value, isPublic: false }));

/** Why the API or the field policies would refuse this card's account or fields, if they would. */
const problemOf = (card: VCard, policies: FieldPolicy[], actor: User): string | undefined => {
  const account = createUserBody.safeParse({ ...accountOf(card), sendInvitation: true });
  if (!account.success) return firstProblem(account.error);
  const custom = customFieldsOf(card);
  const fields = directoryFieldsBody.safeParse({ fields: custom });
  if (!fields.success) return firstProblem(fields.error);
  const violations = [
    ...accountViolations(accountOf(card), policies, actor),
    ...customFieldViolations(Object.fromEntries(custom.map((f) => [f.key, f.value])), policies, actor),
  ];
  return violations.length > 0 ? describeViolations(violations) : undefined;
};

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
    fields: CustomField[],
    actor: User
  ): Promise<void> {
    if (fields.length === 0) return;
    await this.assertMayWrite(userId, fields, actor);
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
            [userId, f.key, f.value, f.isPublic ? 1 : 0]
          );
        }
        await commit(conn);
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
   * `orgUnitId`. Custom fields prefixed with X- are stored as private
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
    // X-ROLE names the roles of a card; unknown names count as none. The whole
    // file is held to the anti-escalation rule before any card is written (#809).
    const rbac = new RbacService(this.pool);
    const authority = new UserAuthorityService(this.pool, 'user.manage');
    const roleIdsOf = new Map<VCard, number[] | undefined>();
    for (const card of cards) {
      const ids = await Promise.all(roleNamesOf(card).map((name) => rbac.getRoleIdByName(name)));
      const known = ids.filter((id): id is number => id !== null);
      const roleIds = known.length > 0 ? known : undefined;
      await authority.assertCanAssignRoles(options.actor, roleIds);
      roleIdsOf.set(card, roleIds);
    }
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
      const problem = problemOf(card, policies, options.actor);
      if (problem) {
        skipped.push({ email: card.email, reason: problem });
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
            account.employeeId ?? null,
            account.phone ?? null,
            account.position ?? null,
          ]
        );
        const userId = userRes.insertId;

        await grantRoles(conn, userId, roleIdsOf.get(card));
        for (const { key, value } of customFieldsOf(card)) {
          await conn.execute(
            `INSERT INTO user_custom_fields (user_id, field_key, field_value, is_public)
             VALUES (?, ?, ?, 0)`,
            [userId, key, value]
          );
        }
        await conn.execute(
          'INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)',
          [userId, options.orgUnitId]
        );
        const link = options.sendInvitations ? await invitations.sendLink(userId, 'invitation', conn) : null;
        await commit(conn);
        inserted++;
        if (link) invitationLinks.push({ email: card.email, link });
      } catch (err) {
        await conn.rollback();
        const refusal = toAppError(err);
        if (!refusal) logger.error('vCard import: a card failed with an unexpected error:', err);
        skipped.push({ email: card.email, reason: refusal?.message ?? 'An internal error occurred' });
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
        const reason = problemOf(card, policies, actor) ?? (existing.has(card.email) ? 'email already exists' : undefined);
        if (reason) return { email: card.email, name, outcome: 'skip' as const, reason };
        existing.add(card.email);
        return { email: card.email, name, outcome: 'create' as const };
      }),
    };
  }
}
