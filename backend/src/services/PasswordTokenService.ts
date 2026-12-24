/**
 * How people set their own password: by giving the current one, or through a
 * one-time link, for a reset or an invitation. The two links differ only in
 * lifetime and wording. An account without a password belongs to its identity
 * provider and gets no link: a local password would outlive the access the
 * provider withdraws.
 *
 * The raw token exists only in the link. It sits in the URL fragment, which a
 * browser never sends, so it reaches no access log or Referer header. The host
 * comes from configuration, never from the request, which the caller controls.
 *
 * @author Luca Ostinelli
 */

import { createHash, randomBytes } from 'crypto';
import bcrypt from 'bcrypt';
import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { config } from '../config';
import { ConflictError, ValidationError } from '../errors';
import { inClause } from '../utils/sql';
import { withTransaction } from '../utils/transaction';
import { AuditLogService } from './AuditLogService';
import { invalidateAuthContext } from './cacheStore';
import { isEmailConfigured, OutgoingEmail } from './MailerService';
import { RefreshTokenService } from './RefreshTokenService';

type SqlExecutor = Pick<Pool, 'execute'>;

export type PasswordLinkPurpose = 'reset' | 'invitation';

/** A link an import could not email, for the administrator to hand over. */
export interface InvitationLink {
  email: string;
  link: string;
}

const SUBJECT: Record<PasswordLinkPurpose, string> = {
  reset: 'Reset your Staff Scheduler password',
  invitation: 'Your Staff Scheduler account',
};

const INTRO: Record<PasswordLinkPurpose, string> = {
  reset: 'Someone asked to reset the password of this account. If it was not you, ignore this email.',
  invitation: 'An account was created for you. Choose a password to start using it.',
};

const randomToken = (): string => randomBytes(32).toString('hex');
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
const ttlMs = (purpose: PasswordLinkPurpose): number =>
  purpose === 'reset' ? config.security.passwordResetTtlMs : config.security.invitationTtlMs;

/** A password nobody knows, for an account whose owner has not chosen one. */
export const unusablePassword = randomToken;

const MAY_HAVE_LINK = 'is_active = 1 AND password_hash IS NOT NULL';
const noLink = () => new ConflictError('Only an active account that signs in with a password can get a password link');

export class PasswordTokenService {
  private audit: AuditLogService;
  private refreshTokens: RefreshTokenService;
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.refreshTokens = new RefreshTokenService(pool);
  }

  /** Creates the person's only valid link; any earlier one stops working. */
  private async issue(
    userId: number,
    purpose: PasswordLinkPurpose,
    handedOver: boolean,
    executor: SqlExecutor
  ): Promise<{ email: string; link: string; expiresAt: Date }> {
    const [rows] = await executor.execute<RowDataPacket[]>(
      `SELECT email FROM users WHERE id = ? AND ${MAY_HAVE_LINK} FOR SHARE`,
      [userId]
    );
    if (!rows[0]) throw noLink();
    const token = randomToken();
    const expiresAt = new Date(Date.now() + ttlMs(purpose));
    await executor.execute(
      `INSERT INTO password_tokens (user_id, token_hash, expires_at, handed_over) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE token_hash = VALUES(token_hash), expires_at = VALUES(expires_at), handed_over = VALUES(handed_over)`,
      [userId, hashToken(token), expiresAt, handedOver]
    );
    return { email: rows[0].email, link: `${config.cors.origin}/set-password#token=${token}`, expiresAt };
  }

  /** Whether there was an account to write to. */
  private async queueEmail(
    purpose: PasswordLinkPurpose,
    recipient: 'id' | 'email',
    value: number | string,
    executor: SqlExecutor
  ): Promise<boolean> {
    const [queued] = await executor.execute<ResultSetHeader>(
      `INSERT INTO email_outbox (recipient_email, subject, password_link_user_id, password_link_purpose)
       SELECT email, ?, id, ? FROM users WHERE ${recipient} = ? AND ${MAY_HAVE_LINK}`,
      [SUBJECT[purpose], purpose, value]
    );
    return queued.affectedRows === 1;
  }

  /**
   * Queues a reset email if the address belongs to an active account with a
   * password. Neither the return value nor the audit entry tells whether it does.
   */
  async requestReset(email: string): Promise<void> {
    if (!isEmailConfigured()) return;
    await this.queueEmail('reset', 'email', email, this.pool);
    await this.audit.write({
      actorId: null,
      action: 'auth.password_reset_requested',
      description: 'Password reset requested',
    });
  }

  /**
   * Sends a person their link: by email, answering `null`, or without email by
   * returning it for the administrator to hand over.
   */
  async sendLink(userId: number, purpose: PasswordLinkPurpose, executor: SqlExecutor): Promise<string | null> {
    if (!isEmailConfigured()) return (await this.issue(userId, purpose, true, executor)).link;
    if (!(await this.queueEmail(purpose, 'id', userId, executor))) throw noLink();
    return null;
  }

  /** Builds a queued email with a fresh link, addressed to the current address. */
  async composeEmail(userId: number, purpose: PasswordLinkPurpose): Promise<OutgoingEmail> {
    const { email, link, expiresAt } = await withTransaction(this.pool, (conn) => this.issue(userId, purpose, false, conn));
    return {
      to: email,
      subject: SUBJECT[purpose],
      text: `${INTRO[purpose]}\n\n${link}\n\nThe link works once and expires on ${expiresAt.toUTCString()}.`,
    };
  }

  /** Drops the person's outstanding link, inside the caller's transaction. */
  async revoke(userId: number, executor: SqlExecutor): Promise<void> {
    await executor.execute('DELETE FROM password_tokens WHERE user_id = ?', [userId]);
  }

  /**
   * Drops the links that were handed over, for accounts that gain a role:
   * whoever holds one could sign in with it (#1299). An emailed link is read by
   * its owner only. To call after the role is stored, in its transaction.
   */
  async revokeHandedOver(userIds: number[], executor: SqlExecutor): Promise<void> {
    await executor.execute(`DELETE FROM password_tokens WHERE handed_over = 1 AND user_id IN (${inClause(userIds)})`);
  }

  /** Stores a password and ends every session of the account. */
  private async store(userId: number, passwordHash: string, executor: SqlExecutor): Promise<void> {
    await executor.execute('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [passwordHash, userId]);
    await this.refreshTokens.revokeAllForUser(userId, executor);
  }

  /** To call after the commit of `store`, as in UserService.updateUser. */
  private async record(userId: number, action: string, description: string): Promise<void> {
    await invalidateAuthContext(userId);
    await this.audit.write({ actorId: userId, action, entityType: 'user', entityId: userId, description });
  }

  /** Changes a person's own password. Outstanding links stop working too. */
  async changePassword(userId: number, currentPassword: string, password: string): Promise<void> {
    const passwordHash = await bcrypt.hash(password, config.security.bcryptRounds);
    await withTransaction(this.pool, async (conn) => {
      const [rows] = await conn.execute<RowDataPacket[]>('SELECT password_hash FROM users WHERE id = ? FOR UPDATE', [userId]);
      const currentHash = rows[0]?.password_hash as string | null | undefined;
      if (!currentHash) throw new ConflictError('This account signs in through its identity provider and has no password here');
      // Not a 401: the web client takes that for an ended session.
      if (!(await bcrypt.compare(currentPassword, currentHash))) throw new ValidationError('The current password is not correct');
      await this.store(userId, passwordHash, conn);
      await this.revoke(userId, conn);
    });
    await this.record(userId, 'auth.password_changed', 'Password changed by its owner');
  }

  /** Spends a link: sets the password and ends every session of the account. */
  async setPassword(token: string, password: string): Promise<void> {
    const tokenHash = hashToken(token);
    const passwordHash = await bcrypt.hash(password, config.security.bcryptRounds);
    const userId = await withTransaction(this.pool, async (conn) => {
      // The users row is locked first, in the order password changes and token
      // rotations use (RefreshTokenService). Two uses of one link meet here.
      const [rows] = await conn.execute<RowDataPacket[]>(
        `SELECT id FROM users
          WHERE id = (SELECT user_id FROM password_tokens WHERE token_hash = ?) AND is_active = 1
            FOR UPDATE`,
        [tokenHash]
      );
      const [spent] = await conn.execute<ResultSetHeader>(
        'DELETE FROM password_tokens WHERE token_hash = ? AND expires_at > ?',
        [tokenHash, new Date()]
      );
      if (!rows[0] || spent.affectedRows !== 1) {
        throw new ValidationError('This link is invalid or has expired. Ask for a new one.');
      }
      const id = rows[0].id as number;
      await this.store(id, passwordHash, conn);
      return id;
    });
    await this.record(userId, 'auth.password_reset_completed', 'Password set through a one-time link');
  }
}
