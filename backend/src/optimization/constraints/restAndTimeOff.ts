/**
 * Rest and time-off soft goals: weekly rest blocks and total days-off rate.
 *
 * Split out of the former single `constraintValidator.ts` — see that
 * file's header for why a validator exists at all. Each function here is a
 * SOFT goal (reported, not a violation): made hard, an understaffed period
 * would become unsolvable, the same reasoning documented on each function
 * below.
 *
 * @author Luca Ostinelli
 */

import type { OptimizationProblem } from '../types';
import { DAY_MS, dateToMs } from '../shiftTime';
import { contractTermsFor } from './hardConstraints';
import type { ValidatedAssignment } from './hardConstraints';

/** The "YYYY-MM-DD" date of a day counted from the epoch. */
const dateOfDay = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** The first and last day the goals below measure over, or null when there is none. */
const spanOf = ({ period, shifts }: OptimizationProblem): [number, number] | null => {
  const days = (period ? [period.start, period.end] : shifts.map((s) => s.date)).sort();
  if (days.length === 0) return null;
  return [dateToMs(days[0]) / DAY_MS, dateToMs(days[days.length - 1]) / DAY_MS];
};

/** A 7-day window in which an employee never got a long enough rest block. */
export interface RestShortfall {
  employeeId: string;
  /** First day of the window, "YYYY-MM-DD". */
  windowStart: string;
  /** Consecutive days off the contract asks for. */
  required: number;
  /** Longest run of consecutive days off actually available in the window. */
  longestRest: number;
}

/**
 * Windows where an employee never gets `min_consecutive_days_off` in a row.
 *
 * WHY THIS IS SEPARATE FROM THE CONSECUTIVE-DAYS CAP. `max_consecutive_days`
 * bounds how long someone works without a break; it says nothing about the
 * break. A schedule of five-on, one-off, five-on, one-off satisfies it
 * completely while the person never gets two days together — which is the
 * difference between "not overworked" and "rested", and only the first was
 * modelled. Two separate single days is not a weekend.
 *
 * WHY A ROLLING 7-DAY WINDOW, AND WHY "AT LEAST ONE BLOCK". Two weaker
 * quantifiers were considered. Requiring EVERY rest run to reach the length
 * forbids a single day off outright, which is often fine and sometimes
 * requested. Requiring one block per schedule PERIOD is meaningless over a
 * month. One block per rolling week is the formulation working-time
 * regulations use, and it is the one that matches what people mean by a
 * weekend.
 *
 * WHY REPORTED RATHER THAN A VIOLATION. This is a SOFT goal. Made hard, an
 * understaffed period becomes unsolvable — and #448 settled that refusing to
 * answer is the wrong response to insufficient staff. Both engines are
 * measured by this; neither is required to reach zero.
 *
 * A day of the schedule without shifts is rest like any other, unless the
 * person works elsewhere (#1266). Days outside its dates are not counted: a
 * window running past the end would show a free block that is really just
 * absence of data. A window the contract covers only in part is
 * not judged either: the contract says nothing about its other days.
 */
export function restShortfalls(
  problem: OptimizationProblem,
  assignments: ValidatedAssignment[]
): RestShortfall[] {
  const shortfalls: RestShortfall[] = [];
  const shiftsById = new Map(problem.shifts.map((s) => [s.id, s]));

  const span = spanOf(problem);
  if (!span) return shortfalls;
  const [firstDay, lastDay] = span;

  for (const emp of problem.employees) {
    const workedDays = new Set<number>();
    for (const a of assignments) {
      if (a.employeeId !== emp.id) continue;
      const shift = shiftsById.get(a.shiftId);
      if (shift) workedDays.add(dateToMs(shift.date) / DAY_MS);
    }
    // Work on other schedules occupies the day just as much.
    for (const ext of emp.existing_assignments ?? []) {
      workedDays.add(dateToMs(ext.date) / DAY_MS);
    }

    // Only windows that fit entirely inside the period are judged.
    for (let start = firstDay; start + 6 <= lastDay; start += 1) {
      const windowStart = dateOfDay(start);
      const required = contractTermsFor(emp, windowStart, dateOfDay(start + 6))?.min_consecutive_days_off;
      if (!required) continue;
      let longest = 0;
      let run = 0;
      for (let d = start; d <= start + 6; d += 1) {
        run = workedDays.has(d) ? 0 : run + 1;
        if (run > longest) longest = run;
      }
      if (longest < required) {
        shortfalls.push({
          employeeId: emp.id,
          windowStart,
          required,
          longestRest: longest,
        });
      }
    }
  }

  return shortfalls;
}

/** How far an employee's total days off in the period falls short of the contract's rate. */
export interface DaysOffShortfall {
  employeeId: string;
  /** Days of the schedule on which the contract is in force. */
  periodDays: number;
  /** `min_days_off_per_period` prorated to `periodDays`, rounded up. */
  required: number;
  /** Days off actually achieved in the period. */
  actual: number;
}

/**
 * Whether each employee gets enough days off in TOTAL across the period,
 * however they're distributed.
 *
 * WHY THIS IS SEPARATE FROM `restShortfalls`. That rule asks for one
 * consecutive rest BLOCK per rolling 7-day window and says nothing about the
 * total — a contract can guarantee a weekend every week while staying silent
 * on whether four weeks of exactly one rest day each adds up to enough time
 * off overall. This rule asks the opposite question: a plain count, blind to
 * how it's distributed. A schedule can satisfy one without the other.
 *
 * WHY THE CONTRACT STORES A RATE, NOT AN ABSOLUTE COUNT. A contract has no
 * fixed schedule length to be absolute about — the period is decided per run.
 * `min_days_off_per_period` is a rate per 7-day reference period, prorated
 * here against the days of the schedule the contract covers
 * (`ceil(rate * periodDays / 7)`).
 *
 * WHY SOFT. Made hard, an understaffed period becomes unsolvable — the same
 * reasoning that keeps coverage and rest blocks soft. Both engines are
 * measured by this; neither is required to reach zero.
 */
export function daysOffShortfalls(
  problem: OptimizationProblem,
  assignments: ValidatedAssignment[]
): DaysOffShortfall[] {
  const shortfalls: DaysOffShortfall[] = [];
  const shiftsById = new Map(problem.shifts.map((s) => [s.id, s]));

  const span = spanOf(problem);
  if (!span) return shortfalls;
  const [firstDay, lastDay] = span;

  for (const emp of problem.employees) {
    const workedDays = new Set<number>();
    for (const a of assignments) {
      if (a.employeeId !== emp.id) continue;
      const shift = shiftsById.get(a.shiftId);
      if (shift) workedDays.add(dateToMs(shift.date) / DAY_MS);
    }
    // Work on other schedules occupies the day just as much.
    for (const ext of emp.existing_assignments ?? []) {
      workedDays.add(dateToMs(ext.date) / DAY_MS);
    }

    for (const { from, to, min_days_off_per_period: rate } of emp.contract_terms ?? []) {
      if (!rate) continue;
      const first = from ? Math.max(firstDay, dateToMs(from) / DAY_MS) : firstDay;
      const last = to ? Math.min(lastDay, dateToMs(to) / DAY_MS) : lastDay;
      if (last < first) continue;

      const periodDays = last - first + 1;
      const required = Math.ceil((rate * periodDays) / 7);
      // Only days inside the span count: work outside it says nothing about
      // the days off within it.
      const worked = [...workedDays].filter((day) => day >= first && day <= last).length;
      const actual = periodDays - worked;
      if (actual < required) {
        shortfalls.push({ employeeId: emp.id, periodDays, required, actual });
      }
    }
  }

  return shortfalls;
}
