/**
 * One-time links that let a person set their own password: the self-service
 * reset and the account invitation. They differ only in lifetime and wording.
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
import { NotFoundError, ValidationError } from '../errors';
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
    executor: SqlExecutor
  ): Promise<{ email: string; link: string; expiresAt: Date }> {
    const [rows] = await executor.execute<RowDataPacket[]>(
      'SELECT email FROM users WHERE id = ? AND is_active = 1 FOR SHARE',
      [userId]
    );
    if (!rows[0]) throw new NotFoundError('User not found');
    const token = randomToken();
    const expiresAt = new Date(Date.now() + ttlMs(purpose));
    await executor.execute(
      `INSERT INTO password_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE token_hash = VALUES(token_hash), expires_at = VALUES(expires_at)`,
      [userId, hashToken(token), expiresAt]
    );
    return { email: rows[0].email, link: `${config.cors.origin}/set-password#token=${token}`, expiresAt };
  }

  private async queueEmail(
    purpose: PasswordLinkPurpose,
    recipient: 'id' | 'email',
    value: number | string,
    executor: SqlExecutor
  ): Promise<void> {
    await executor.execute(
      `INSERT INTO email_outbox (recipient_email, subject, password_link_user_id, password_link_purpose)
       SELECT email, ?, id, ? FROM users WHERE ${recipient} = ? AND is_active = 1`,
      [SUBJECT[purpose], purpose, value]
    );
  }

  /**
   * Queues a reset email if the address belongs to an active account. Neither
   * the return value nor the audit entry tells whether it does.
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
   * Invites a person to choose a password: by email, answering `null`, or
   * without email by returning the link for the administrator to hand over.
   */
  async invite(userId: number, executor: SqlExecutor): Promise<string | null> {
    if (!isEmailConfigured()) return (await this.issue(userId, 'invitation', executor)).link;
    await this.queueEmail('invitation', 'id', userId, executor);
    return null;
  }

  /** Builds a queued email with a fresh link, addressed to the current address. */
  async composeEmail(userId: number, purpose: PasswordLinkPurpose): Promise<OutgoingEmail> {
    const { email, link, expiresAt } = await withTransaction(this.pool, (conn) => this.issue(userId, purpose, conn));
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
      await conn.execute('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [passwordHash, id]);
      await this.refreshTokens.revokeAllForUser(id, conn);
      return id;
    });
    // After the commit, as in UserService.updateUser.
    await invalidateAuthContext(userId);
    await this.audit.write({
      actorId: userId,
      action: 'auth.password_reset_completed',
      entityType: 'user',
      entityId: userId,
      description: 'Password set through a one-time link',
    });
  }
}
