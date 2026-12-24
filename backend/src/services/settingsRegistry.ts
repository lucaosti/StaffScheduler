/**
 * Every system setting the application reads.
 *
 * A row of `system_settings` that nothing reads is a switch that does nothing,
 * and a setting that is read but never seeded cannot be found by an
 * administrator. A new setting is therefore declared here and seeded by a
 * migration; `api.integration.test.ts` fails when the two differ.
 *
 * `runtime.mode` is not here: it is a marker the seed scripts write, not a
 * setting someone changes.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { currencyCode, retentionMonths } from '../schemas';

/** Settings are stored as text. */
const numeric = (min: number, max: number) =>
  z.string().trim().min(1, 'A number is required').pipe(z.coerce.number<string>().min(min).max(max));

interface Setting {
  schema: z.ZodType;
  default: string;
  /** Who applies the value. */
  readBy: string;
}

export const SETTINGS = {
  'general.currency': { schema: currencyCode, default: 'EUR', readBy: 'useFormatCurrency in the web app' },
  'scheduling.max_hours_per_week': { schema: numeric(1, 168), default: '40', readBy: 'WorkingTimeLimitsService' },
  'scheduling.max_consecutive_days': { schema: numeric(1, 14), default: '5', readBy: 'WorkingTimeLimitsService' },
  'scheduling.min_hours_between_shifts': { schema: numeric(1, 24), default: '8', readBy: 'WorkingTimeLimitsService' },
  'attendance.late_clock_in_grace_minutes': { schema: numeric(0, 1440), default: '10', readBy: 'AttendanceService' },
  'attendance.early_clock_out_grace_minutes': { schema: numeric(0, 1440), default: '10', readBy: 'AttendanceService' },
  'privacy.notifications_months': { schema: retentionMonths, default: '0', readBy: 'RetentionWorker' },
  'privacy.attendance_months': { schema: retentionMonths, default: '0', readBy: 'RetentionWorker' },
  'privacy.time_off_months': { schema: retentionMonths, default: '0', readBy: 'RetentionWorker' },
} satisfies Record<string, Setting>;

type SettingName = keyof typeof SETTINGS;

/** The setting a (category, key) pair names, if the application has it. */
export const findSetting = (category: string, key: string): Setting | undefined =>
  (SETTINGS as Record<string, Setting>)[`${category}.${key}`];

/** The numbers of a category. A missing or unusable value gives the default. */
export const readNumbers = async <C extends 'scheduling' | 'attendance' | 'privacy'>(
  db: Pool | PoolConnection,
  category: C
): Promise<Record<Extract<SettingName, `${C}.${string}`>, number>> => {
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT `key`, value FROM system_settings WHERE category = ?',
    [category]
  );
  const stored = new Map(rows.map((row) => [`${category}.${row.key}`, row.value]));
  const numbers = Object.entries<Setting>(SETTINGS)
    .filter(([name]) => name.startsWith(`${category}.`))
    .map(([name, setting]) => [name, Number(setting.schema.safeParse(stored.get(name)).data ?? setting.default)]);
  return Object.fromEntries(numbers);
};
