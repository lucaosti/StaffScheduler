/**
 * Two-factor authentication service (F15) — method-registry dispatcher.
 *
 * Delegates enrollment/verification to a `TwoFactorMethodProvider` keyed by
 * `TwoFactorMethodType`. TOTP, email and WebAuthn are all registered —
 * a further method type is a new class implementing the interface plus one
 * line in this map, with no change needed here or in the routes. Recovery
 * codes stay here, centrally, one set per user regardless of how many
 * methods are enrolled — they prove account ownership, not possession of a
 * specific method.
 *
 * Every public method defaults `methodType` to `'totp'`, so this refactor is
 * a no-op from every existing call site's perspective (routes/auth.ts,
 * routes/twoFactor.ts) until a second provider is registered and a caller
 * explicitly asks for it.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ConflictError, ForbiddenError } from '../errors';
import bcrypt from 'bcrypt';
import { generateRecoveryCodes } from '../utils/totp';
import { config } from '../config';
import { logger } from '../config/logger';
import { TwoFactorMethodProvider, TwoFactorMethodType, TwoFactorSetupPayload } from './TwoFactorMethodProvider';
import { isEmailConfigured } from './MailerService';
import { TotpProvider } from './TotpProvider';
import { EmailCodeProvider } from './EmailCodeProvider';
import { WebAuthnProvider } from './WebAuthnProvider';

interface TwoFactorEnablePayload {
  /** Only non-empty the FIRST time any method is enabled for the user — a second method reuses the existing recovery codes. */
  recoveryCodes: string[];
}

export class TwoFactorService {
  private readonly providers: Partial<Record<TwoFactorMethodType, TwoFactorMethodProvider>>;

  constructor(private pool: Pool) {
    this.providers = {
      totp: new TotpProvider(pool),
      email: new EmailCodeProvider(pool),
      webauthn: new WebAuthnProvider(pool),
    };
  }

  private resolveProvider(methodType: TwoFactorMethodType): TwoFactorMethodProvider {
    const provider = this.providers[methodType];
    if (!provider) throw new ConflictError(`Two-factor method '${methodType}' is not available`);
    return provider;
  }

  /**
   * Requests a fresh challenge for an already-enabled method (email
   * sends it out of band and returns nothing; WebAuthn has no delivery
   * channel — the challenge itself is what the caller returns to the
   * client). Throws for a method whose provider doesn't implement this,
   * same as an unregistered method type.
   */
  async requestChallenge(userId: number, methodType: TwoFactorMethodType): Promise<Record<string, unknown> | void> {
    const provider = this.resolveProvider(methodType);
    if (!provider.requestChallenge) {
      throw new ConflictError(`Two-factor method '${methodType}' does not use a requested challenge`);
    }
    return provider.requestChallenge(userId);
  }

  /**
   * Step 1 of enrollment — refused for a method that is already enabled
   * (#817). Every provider's setup writes a pending row, and used to do so by
   * upserting `enabled = 0` over whatever was there: on an enabled method that
   * turned 2FA off with no code, bypassing the code `/2fa/disable` demands, so
   * a stolen session could strip the owner's second factor (and, for TOTP,
   * enrol its own secret). Changing an enrolled method means disabling it with
   * a valid code first.
   *
   * Checked here rather than in each provider: it is one rule for every
   * method, a future provider gets it without remembering to, and it runs
   * before email setup would deliver a code nobody should receive. Each
   * provider's upsert also leaves an enabled row untouched, as the backstop
   * for a setup racing a concurrent enable past this check.
   *
   * That backstop means a setup losing such a race stored nothing, so the
   * method is re-read after the provider runs and the same 409 is returned
   * instead of setup data (a TOTP secret/QR, WebAuthn options) that could
   * never be confirmed. Email will already have sent its code by then;
   * that is accepted rather than reordered, because the code is useless —
   * `confirmEnable` refuses an enabled row — and checking before sending is
   * exactly what the first read already does for every non-racing call.
   *
   * Once any method is enabled, adding another needs `proven`: a stolen
   * session could otherwise enrol a factor that outlives a password change
   * (#912). An unproven setup that raced the first enable is discarded, here
   * or by `confirmEnable`, whichever of the two runs last.
   */
  async beginSetup(
    userId: number,
    accountLabel: string,
    methodType: TwoFactorMethodType = 'totp',
    proven = false
  ): Promise<TwoFactorSetupPayload> {
    const provider = this.resolveProvider(methodType);
    await this.assertNotEnabled(userId, methodType);
    if (!proven && (await this.hasAnyEnabled(userId))) {
      throw new ForbiddenError('Adding a method requires a valid code from one you already use, or a recovery code');
    }
    const payload = await provider.beginSetup(userId, accountLabel);
    await this.assertNotEnabled(userId, methodType);
    if (!proven && (await this.hasAnyEnabled(userId))) {
      await this.discardPendingSetups(userId);
      throw new ConflictError('Another method was enabled in the meantime — start again');
    }
    return payload;
  }

  private async discardPendingSetups(userId: number): Promise<void> {
    await this.pool.execute('DELETE FROM two_factor_methods WHERE user_id = ? AND enabled = 0', [userId]);
  }

  private async assertNotEnabled(userId: number, methodType: TwoFactorMethodType): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT enabled FROM two_factor_methods WHERE user_id = ? AND method_type = ? LIMIT 1`,
      [userId, methodType]
    );
    if (rows[0]?.enabled) {
      throw new ConflictError('2FA is already enabled for this method — disable it before setting it up again');
    }
  }

  /**
   * Step 2 of enrollment. Recovery codes are generated once — the first time
   * ANY method is enabled for the user — and reused across further methods,
   * since they authenticate the account, not the method.
   */
  async confirmEnable(userId: number, code: string, methodType: TwoFactorMethodType = 'totp'): Promise<TwoFactorEnablePayload> {
    await this.resolveProvider(methodType).confirmEnable(userId, code);

    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT two_factor_recovery_codes FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );
    if (rows.length > 0 && rows[0].two_factor_recovery_codes) {
      logger.info(`2FA method '${methodType}' enabled for user ${userId} (existing recovery codes kept)`);
      return { recoveryCodes: [] };
    }

    const codes = generateRecoveryCodes(10);
    const hashed = await Promise.all(codes.map((c) => bcrypt.hash(c, config.security.bcryptRounds)));
    await this.pool.execute(
      `UPDATE users SET two_factor_recovery_codes = ? WHERE id = ?`,
      [JSON.stringify(hashed), userId]
    );
    await this.discardPendingSetups(userId);
    logger.info(`2FA method '${methodType}' enabled for user ${userId} (recovery codes issued)`);
    return { recoveryCodes: codes };
  }

  /**
   * Removes one method's enrollment. When that was the user's last enabled
   * method, recovery codes are cleared too — they authenticate "you have a
   * working second factor," which is no longer true once none remain.
   */
  async disable(userId: number, methodType: TwoFactorMethodType = 'totp'): Promise<void> {
    await this.resolveProvider(methodType).disable(userId);

    const stillEnabled = await this.hasAnyEnabled(userId);
    if (!stillEnabled) {
      await this.pool.execute(`UPDATE users SET two_factor_recovery_codes = NULL WHERE id = ?`, [userId]);
    }
    logger.info(`2FA method '${methodType}' disabled for user ${userId}`);
  }

  async verifyCode(userId: number, code: string, methodType: TwoFactorMethodType = 'totp'): Promise<boolean> {
    return this.resolveProvider(methodType).verifyCode(userId, code);
  }

  async isEnabled(userId: number, methodType: TwoFactorMethodType = 'totp'): Promise<boolean> {
    return this.resolveProvider(methodType).isEnabled(userId);
  }

  /** True iff the user has at least one enrolled, enabled method of any type. */
  async hasAnyEnabled(userId: number): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 FROM two_factor_methods WHERE user_id = ? AND enabled = 1 LIMIT 1`,
      [userId]
    );
    return rows.length > 0;
  }

  /**
   * Every enabled method type for the user, in no particular order — what
   * the login challenge screen and the Settings page both need to know
   * which method(s) to present (#591). Reads `two_factor_methods` directly
   * rather than calling each provider's `isEnabled`, since that would be
   * one query per registered provider instead of one query total.
   */
  async listEnabledMethods(userId: number): Promise<TwoFactorMethodType[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT method_type FROM two_factor_methods WHERE user_id = ? AND enabled = 1`,
      [userId]
    );
    return rows.map((row) => row.method_type as TwoFactorMethodType);
  }

  /** The methods that can be set up now: a code cannot be sent while email is off. */
  listAvailableMethods(): TwoFactorMethodType[] {
    return (Object.keys(this.providers) as TwoFactorMethodType[]).filter(
      (methodType) => methodType !== 'email' || isEmailConfigured()
    );
  }

  /**
   * Tries `code` against the stored hashed recovery codes; on match,
   * removes that code from the list (single-use) and returns true.
   */
  async consumeRecoveryCode(userId: number, code: string): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT two_factor_recovery_codes FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );
    if (rows.length === 0) return false;
    const stored = rows[0].two_factor_recovery_codes as string | null;
    if (!stored) return false;
    let codes: string[];
    try {
      codes = JSON.parse(stored) as string[];
    } catch {
      return false;
    }
    for (let i = 0; i < codes.length; i++) {
      const matches = await bcrypt.compare(code, codes[i]);
      if (matches) {
        const remaining = [...codes.slice(0, i), ...codes.slice(i + 1)];
        // Compare-and-set on the previous value: if a concurrent login
        // consumed a code in the meantime the stored JSON no longer matches,
        // affectedRows is 0 and this attempt is rejected instead of silently
        // resurrecting the concurrently-consumed code.
        const [result] = await this.pool.execute<ResultSetHeader>(
          `UPDATE users SET two_factor_recovery_codes = ?
            WHERE id = ? AND two_factor_recovery_codes = ?`,
          [JSON.stringify(remaining), userId, stored]
        );
        return result.affectedRows > 0;
      }
    }
    return false;
  }
}
