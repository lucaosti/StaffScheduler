/**
 * Self-service preferences (F07).
 *
 * Thin CRUD over `user_preferences`, whose limits the compliance engine reads
 * at assignment time, and `user_shift_preferences`, which only steer the
 * generated schedules.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { ShiftPreference, ShiftPreferences } from '../schemas';
import { DateUtils } from '../utils';
import { withTransaction } from '../utils/transaction';
import { ValidationError } from '../errors';
import { logger } from '../config/logger';
import { WorkingTimeLimitsService, type ExplainedLimits } from './WorkingTimeLimitsService';

interface UserPreferences {
  userId: number;
  maxHoursPerWeek: number;
  minHoursPerWeek: number;
  maxConsecutiveDays: number;
  notes: string | null;
  updatedAt: string;
}

interface UpsertPreferencesInput {
  maxHoursPerWeek?: number;
  minHoursPerWeek?: number;
  maxConsecutiveDays?: number;
  notes?: string | null;
}

const mapRow = (row: RowDataPacket): UserPreferences => ({
  userId: row.user_id as number,
  maxHoursPerWeek: row.max_hours_per_week as number,
  minHoursPerWeek: row.min_hours_per_week as number,
  maxConsecutiveDays: row.max_consecutive_days as number,
  notes: (row.notes as string | null) ?? null,
  updatedAt: row.updated_at as string,
});

const validate = (input: UpsertPreferencesInput): void => {
  if (input.maxHoursPerWeek !== undefined && input.maxHoursPerWeek <= 0) {
    throw new ValidationError('maxHoursPerWeek must be positive');
  }
  if (input.minHoursPerWeek !== undefined && input.minHoursPerWeek < 0) {
    throw new ValidationError('minHoursPerWeek must be non-negative');
  }
  if (
    input.maxHoursPerWeek !== undefined &&
    input.minHoursPerWeek !== undefined &&
    input.minHoursPerWeek > input.maxHoursPerWeek
  ) {
    throw new ValidationError('minHoursPerWeek cannot exceed maxHoursPerWeek');
  }
  if (
    input.maxConsecutiveDays !== undefined &&
    (input.maxConsecutiveDays < 1 || input.maxConsecutiveDays > 14)
  ) {
    throw new ValidationError('maxConsecutiveDays must be between 1 and 14');
  }
};

export class PreferencesService {
  constructor(private pool: Pool) {}

  async getByUserId(userId: number): Promise<UserPreferences | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT * FROM user_preferences WHERE user_id = ? LIMIT 1`,
      [userId]
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /** What is stored for the person, and the limits that apply to them today with where each comes from. */
  async getWithLimits(userId: number): Promise<{ preferences: UserPreferences | null; limits: ExplainedLimits }> {
    const today = DateUtils.toLocalDateString(new Date());
    const { explained } = await new WorkingTimeLimitsService(this.pool).resolve([userId], today, today);
    return { preferences: await this.getByUserId(userId), limits: explained.get(userId)! };
  }

  /** Upsert: update if a row exists for the user, otherwise insert. */
  async upsert(userId: number, input: UpsertPreferencesInput): Promise<UserPreferences> {
    validate(input);

    const existing = await this.getByUserId(userId);
    if (existing) {
      const next = {
        max_hours_per_week: input.maxHoursPerWeek ?? existing.maxHoursPerWeek,
        min_hours_per_week: input.minHoursPerWeek ?? existing.minHoursPerWeek,
        max_consecutive_days: input.maxConsecutiveDays ?? existing.maxConsecutiveDays,
        notes: input.notes !== undefined ? input.notes : existing.notes,
      };
      await this.pool.execute<ResultSetHeader>(
        `UPDATE user_preferences
            SET max_hours_per_week = ?, min_hours_per_week = ?, max_consecutive_days = ?, notes = ?
          WHERE user_id = ?`,
        [
          next.max_hours_per_week,
          next.min_hours_per_week,
          next.max_consecutive_days,
          next.notes,
          userId,
        ]
      );
      logger.info(`Preferences updated for user ${userId}`);
    } else {
      await this.pool.execute<ResultSetHeader>(
        `INSERT INTO user_preferences
            (user_id, max_hours_per_week, min_hours_per_week, max_consecutive_days, notes)
         VALUES (?, ?, ?, ?, ?)`,
        [
          userId,
          input.maxHoursPerWeek ?? 40,
          input.minHoursPerWeek ?? 0,
          input.maxConsecutiveDays ?? 5,
          input.notes ?? null,
        ]
      );
      logger.info(`Preferences created for user ${userId}`);
    }

    const refreshed = await this.getByUserId(userId);
    if (!refreshed) throw new Error('Failed to retrieve preferences after upsert');
    return refreshed;
  }

  /** When the person would rather work, or rather not. */
  async getShiftPreferences(userId: number): Promise<ShiftPreferences> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT weekday, time_of_day AS timeOfDay, wish FROM user_shift_preferences
        WHERE user_id = ? ORDER BY weekday, time_of_day`,
      [userId]
    );
    return { preferences: rows as ShiftPreference[] };
  }

  async replaceShiftPreferences(userId: number, { preferences }: ShiftPreferences): Promise<void> {
    await withTransaction(this.pool, async (conn) => {
      // Two saves of the same person take turns, so their rows never mix.
      await conn.execute(`SELECT id FROM users WHERE id = ? FOR UPDATE`, [userId]);
      await conn.execute(`DELETE FROM user_shift_preferences WHERE user_id = ?`, [userId]);
      if (preferences.length === 0) return;
      await conn.query(
        `INSERT INTO user_shift_preferences (user_id, weekday, time_of_day, wish) VALUES ?`,
        [preferences.map((p) => [userId, p.weekday, p.timeOfDay, p.wish])]
      );
    });
    logger.info(`Shift preferences saved for user ${userId}`);
  }
}
