/**
 * Shared date and validation helpers.
 *
 * WHY THIS FILE SHRANK: it also exported CryptoUtils, HierarchyUtils and
 * ResponseUtils — 126 of its 291 lines — none of which had a single production
 * consumer; the only references anywhere in `src/` were their own unit tests.
 * knip did not flag them because the barrel itself is used and a test import
 * counts as usage, so they sat behind a green dead-code gate.
 *
 * CryptoUtils was the one worth removing on more than tidiness grounds: it
 * offered `hashPassword` returning `{ hash, salt }`, a second way to handle
 * credentials next to the real path, which is bcrypt through UserService
 * against the `password_hash` column. Unused code that looks like the
 * authentication helper is an invitation to use it.
 *
 * @author Luca Ostinelli
 */

import { logger } from '../config/logger';

export class DateUtils {
  /**
   * Convert Date to MySQL datetime format
   */
  static toMySQLDateTime(date: Date): string {
    return date.toISOString().slice(0, 19).replace('T', ' ');
  }

  /**
   * Convert Date to MySQL date format
   */
  static toMySQLDate(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  /** The calendar day of a moment, in the time zone of the organization (`TZ`). */
  static toLocalDateString(moment: Date): string {
    const y = moment.getFullYear();
    const m = String(moment.getMonth() + 1).padStart(2, '0');
    const d = String(moment.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  /**
   * Add days to a date
   */
  static addDays(date: Date, days: number): Date {
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
  }

  /**
   * Check if date is within range
   */
  static isWithinRange(date: Date, start: Date, end: Date): boolean {
    return date >= start && date <= end;
  }

  /**
   * Get start of day
   */
  static startOfDay(date: Date): Date {
    const result = new Date(date);
    result.setHours(0, 0, 0, 0);
    return result;
  }

  /**
   * Get end of day
   */
  static endOfDay(date: Date): Date {
    const result = new Date(date);
    result.setHours(23, 59, 59, 999);
    return result;
  }

  /**
   * Absolute `[start, end]` MySQL DATETIME strings for a shift, rolling an
   * overnight shift's end into the following day.
   *
   * WHY THIS IS NEEDED AT ALL: a shift is stored as a DATE plus two TIME
   * columns, so a 22:00–06:00 block has `end_time < start_time` and any
   * wall-clock comparison reads it as ending before it begins. Every consumer
   * that reasons about when a shift actually runs has to reconstruct the
   * absolute interval first — the constraint validator, both optimizer
   * engines, the calendar feed, and conflict detection.
   *
   * The shift's DATE is its START date by definition, which also settles where
   * an overnight shift's hours are counted: entirely against the day it starts.
   * That is what `constraintValidator`'s daily-hours rule already does (it
   * buckets on `shift.date` using the overnight-aware duration), and stating it
   * here makes the convention explicit rather than emergent — a night worker's
   * Monday-night shift is a Monday shift, not four hours of Monday and four of
   * Tuesday.
   */
  static shiftBounds(
    date: string,
    startTime: string,
    endTime: string
  ): [string, string] {
    const start = new Date(`${date}T${DateUtils.padTime(startTime)}Z`);
    const end = new Date(`${date}T${DateUtils.padTime(endTime)}Z`);
    // `<=` and not `<`: the request schemas reject equal times, but if one ever
    // appears a full day is the safe reading, since a zero-length shift would
    // conflict with nothing.
    if (end.getTime() <= start.getTime()) end.setUTCDate(end.getUTCDate() + 1);
    return [DateUtils.toMySQLDateTime(start), DateUtils.toMySQLDateTime(end)];
  }

  /** Normalises "HH:MM" to "HH:MM:SS"; MySQL TIME columns read back either way. */
  private static padTime(time: string): string {
    return time.length === 5 ? `${time}:00` : time;
  }
}

export class ValidationUtils {
  /**
   * Reads a JSON column, whichever of its two shapes the driver hands back.
   *
   * WHY BOTH SHAPES. mysql2 parses a `JSON` column into an object already,
   * while an older driver — and any column kept as `TEXT` — returns the raw
   * string. Both appear in the wild, so every reader has to accept either.
   *
   * WHY IT NEVER THROWS. A malformed value in ONE row would otherwise raise a
   * bare `SyntaxError` out of a row mapper. That is not an `AppError`, so
   * `errorHandler` renders it as a 500 — and since these mappers run inside
   * list endpoints, one corrupted row made the WHOLE list unreadable rather
   * than just itself. Five call sites had no guard at all before this existed,
   * one of them on the attendance clock-in path, where a single malformed
   * geofence polygon would have stopped attendance for an entire department
   * (#723).
   *
   * WHY IT LOGS. Falling back silently trades an outage for data that is
   * quietly wrong, which is the worse failure of the two to diagnose. The row
   * still renders — with the caller's fallback — and the corruption is
   * recorded where an operator can find it. `context` names the column so the
   * log line identifies what to go and fix.
   *
   * The caller supplies the fallback because only the caller knows what an
   * absent value means for its own shape: `{}` for a payload, `[]` for a
   * list, `null` for "not configured".
   */
  static parseJsonColumn<T>(raw: unknown, fallback: T, context: string): T {
    if (raw === null || raw === undefined) return fallback;
    if (typeof raw !== 'string') return raw as T;
    if (raw.length === 0) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch (error) {
      logger.error(`Malformed JSON in ${context}; falling back`, {
        error: (error as Error).message,
        // Bounded: a corrupted column can be arbitrarily large, and the point
        // is to identify the row, not to reproduce it in the log.
        value: raw.slice(0, 200),
      });
      return fallback;
    }
  }

  /**
   * Parses a DB-stored JSON string expected to contain an array of strings.
   * Returns [] on malformed JSON or a non-array value instead of throwing,
   * so one corrupted row can never take down a whole request (the RBAC
   * delegation path runs on every authenticated request).
   *
   * Kept distinct from `parseJsonColumn` rather than folded into it: this one
   * also FILTERS, dropping non-string members of an otherwise valid array, so
   * a caller reading permission codes cannot receive a number among them.
   */
  static parseStringArray(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
    const parsed = ValidationUtils.parseJsonColumn<unknown>(raw, [], 'a string-array column');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  }

  /**
   * Validate email format
   */
  static isValidEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  }

  /**
   * Validate password strength
   */
  static isValidPassword(password: string): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    
    if (password.length < 8) {
      errors.push('Password must be at least 8 characters long');
    }
    
    if (!/[A-Z]/.test(password)) {
      errors.push('Password must contain at least one uppercase letter');
    }
    
    if (!/[a-z]/.test(password)) {
      errors.push('Password must contain at least one lowercase letter');
    }
    
    if (!/\d/.test(password)) {
      errors.push('Password must contain at least one number');
    }
    
    if (!/[!@#$%^&*(),.?":{}|<>]/.test(password)) {
      errors.push('Password must contain at least one special character');
    }
    
    return {
      valid: errors.length === 0,
      errors
    };
  }

  /**
   * Validate UUID format
   */
  static isValidUUID(uuid: string): boolean {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return uuidRegex.test(uuid);
  }

  /**
   * Sanitize string input
   */
  static sanitizeString(input: string): string {
    return input.trim().replace(/[<>]/g, '');
  }
}

