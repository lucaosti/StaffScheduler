/**
 * Splits punches into the hour categories payroll needs.
 *
 * Night and Sunday are read from the local clock, but durations are elapsed
 * time, so a night with a daylight saving change counts the hours worked.
 *
 * @author Luca Ostinelli
 */

const HOUR_MS = 3_600_000;
const NIGHT_ENDS = 6;
const NIGHT_STARTS = 22;

export interface Punch {
  clockIn: Date;
  clockOut: Date;
  /** Identifies the Monday to Sunday week the punch starts in. */
  week: string;
  weeklyLimit: number;
  /** False for a punch that only fills the week up to the limit. */
  counted: boolean;
}

/** Overtime, night and Sunday hours are all part of the total, and can overlap. */
export interface WorkedHours {
  totalHours: number;
  overtimeHours: number;
  nightHours: number;
  sundayHours: number;
}

/** Elapsed milliseconds of a punch, cut wherever the night or the day changes. */
const split = (clockIn: Date, clockOut: Date) => {
  const ms = { total: 0, night: 0, sunday: 0 };
  let from = clockIn;
  while (from < clockOut) {
    const hour = from.getHours();
    const cut = new Date(from);
    cut.setHours(hour < NIGHT_ENDS ? NIGHT_ENDS : hour < NIGHT_STARTS ? NIGHT_STARTS : 24, 0, 0, 0);
    const to = cut < clockOut ? cut : clockOut;
    const elapsed = to.getTime() - from.getTime();
    ms.total += elapsed;
    if (hour < NIGHT_ENDS || hour >= NIGHT_STARTS) ms.night += elapsed;
    if (from.getDay() === 0) ms.sunday += elapsed;
    from = to;
  }
  return ms;
};

const toHours = (ms: number): number => Math.round((ms / HOUR_MS) * 100) / 100;

/** The hours of one person's punches, given in the order they were made. */
export const workedHours = (punches: Punch[]): WorkedHours => {
  const sum = { total: 0, overtime: 0, night: 0, sunday: 0 };
  const weeks = new Map<string, number>();
  for (const { clockIn, clockOut, week, weeklyLimit, counted } of punches) {
    const ms = split(clockIn, clockOut);
    const before = weeks.get(week) ?? 0;
    const after = before + ms.total;
    weeks.set(week, after);
    if (!counted) continue;
    sum.total += ms.total;
    sum.overtime += Math.max(0, after - Math.max(before, weeklyLimit * HOUR_MS));
    sum.night += ms.night;
    sum.sunday += ms.sunday;
  }
  return {
    totalHours: toHours(sum.total),
    overtimeHours: toHours(sum.overtime),
    nightHours: toHours(sum.night),
    sundayHours: toHours(sum.sunday),
  };
};
