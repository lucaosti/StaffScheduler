/**
 * The limit on average weekly hours (#1054): in any run of `weeks` consecutive
 * weeks, no more than `hours` a week.
 *
 * One definition for the validator, the greedy engine and ComplianceEngine.
 * `_add_average_hours_constraints` in schedule_optimizer.py is held to it by
 * the parity suite.
 *
 * WHY A DAY OF LEAVE COUNTS AS A SEVENTH OF THE LIMIT. Directive 2003/88/EC
 * (Art. 16) leaves leave out of the average, so that it cannot make room for
 * longer weeks. Counting the limit on such a day says the same thing, and
 * keeps every window the same length.
 *
 * @author Luca Ostinelli
 */

import { DAY_MS, dateToMs, exceedsHours, shiftMinutes, type ShiftTimes } from './shiftTime';

export interface AverageHoursLimit {
  hours: number;
  weeks: number;
}

/** Minutes that count on each day, by day from the epoch. */
export type DayLoad = Map<number, number>;

const dayOf = (date: string): number => dateToMs(date) / DAY_MS;

/** How many days away work can still share a window with a shift. */
export const averageReachDays = (limits: AverageHoursLimit[] = []): number =>
  Math.max(0, ...limits.map(({ weeks }) => weeks * 7 - 1));

/** The minutes that count on each date, from work and whole days of leave. */
export const countedMinutes = (
  { hours }: AverageHoursLimit,
  work: ShiftTimes[],
  leaveDays: string[] = []
): Record<string, number> => {
  const counted: Record<string, number> = {};
  for (const shift of work) counted[shift.date] = (counted[shift.date] ?? 0) + shiftMinutes(shift);
  for (const date of leaveDays) counted[date] = (counted[date] ?? 0) + (hours * 60) / 7;
  return counted;
};

export const dayLoad = (counted: Record<string, number>): DayLoad =>
  new Map(Object.entries(counted).map(([date, minutes]) => [dayOf(date), minutes]));

export const addToLoad = (load: DayLoad, shift: ShiftTimes): void => {
  const day = dayOf(shift.date);
  load.set(day, (load.get(day) ?? 0) + shiftMinutes(shift));
};

/**
 * The highest weekly average over the windows that contain `date`, once
 * `adding` minutes are worked that day, or null when it is within the limit.
 */
export const averageHoursBreach = (
  { hours, weeks }: AverageHoursLimit,
  load: DayLoad,
  date: string,
  adding = 0
): number | null => {
  const length = weeks * 7;
  const day = dayOf(date);
  let total = adding;
  for (let d = day - length + 1; d <= day; d++) total += load.get(d) ?? 0;
  let highest = total;
  for (let d = day + 1; d < day + length; d++) {
    total += (load.get(d) ?? 0) - (load.get(d - length) ?? 0);
    highest = Math.max(highest, total);
  }
  return exceedsHours(highest, hours * weeks) ? highest / 60 / weeks : null;
};
