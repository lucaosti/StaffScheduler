/**
 * When a shift actually runs: the overnight-aware time arithmetic both
 * scheduling engines depend on.
 *
 * WHY THIS MODULE EXISTS. A shift is stored as a DATE plus two TIME columns,
 * so a 22:00–06:00 block has `end_time < start_time` and any naive comparison
 * reads it as ending before it begins. Every consumer that reasons about when
 * a shift runs must reconstruct the absolute interval first — and each was
 * doing it for itself. `constraintValidator` and `ScheduleOptimizerORTools`
 * carried byte-for-byte equivalent private copies, kept in step by a comment
 * reading "Matches ScheduleOptimizer._shiftBoundsMs".
 *
 * A comment is not a mechanism. `constraintValidator` is the single source of
 * truth for what a legal schedule is, and it cannot be that while the notion
 * of when a shift runs is re-derived beside it. Two overnight defects were
 * found in this area recently — conflict detection blind to midnight-crossing
 * overlaps, and dashboard aggregates returning negative hours — both from an
 * independent reimplementation of exactly this rule.
 *
 * WHY NOT ALSO THE PYTHON AND SQL COPIES. `schedule_optimizer.py` and
 * `utils/sql.ts` implement the same rule in other runtimes, and no shared
 * module can span them. That duplication is structural rather than accidental,
 * and the parity suite is what holds the Python copy to this one: it runs both
 * engines against the canonical validator, so a divergence in overnight
 * handling is a red test rather than a silent difference.
 *
 * ZERO-LENGTH SHIFTS SPAN A FULL DAY, in both readings. They disagreed when
 * this module was first extracted — bounds said 24 hours, hours said zero — a
 * discrepancy inherited from the copies it replaced and left in place then,
 * because changing semantics inside a consolidation would have hidden a
 * behavioural change. Reconciled since, toward 24 hours: for a cap,
 * over-counting refuses work that might have been allowed, while a zero-hour
 * shift is invisible to every limit, so someone could hold an unbounded number
 * of them. The request schemas reject `start === end`, so the shape can only
 * arrive by direct insert or a seed — which the seeds do, bypassing
 * validation, which is why the readers had to agree rather than the case being
 * dismissed as impossible.
 *
 * @author Luca Ostinelli
 */

/**
 * The shape any shift-like row must have for this arithmetic.
 *
 * Deliberately structural rather than the full `Shift`: the callers include
 * an employee's `existing_assignments`, which carry only a date and two times
 * and have no id. Demanding more than the arithmetic uses would force those
 * call sites to invent fields.
 */
export interface ShiftTimes {
  date: string;
  start_time: string;
  end_time: string;
  /** Unpaid break inside the shift: not worked, so no hours count it. Absent means none. */
  break_minutes?: number;
}

/** The part of a shift its length depends on. */
export type ShiftClock = Omit<ShiftTimes, 'date'>;

export const DAY_MS = 86_400_000;

/** Minutes since midnight for "HH:MM" (or "HH:MM:SS"). */
export const timeToMinutes = (time: string): number => {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
};

/**
 * UTC midnight of a "YYYY-MM-DD" date, in ms.
 *
 * Anchored to UTC on purpose: these values are only ever compared with each
 * other, so a consistent origin matters and the host's timezone must not.
 */
export const dateToMs = (date: string): number => new Date(`${date}T00:00:00Z`).getTime();

/**
 * Absolute `[start, end]` timestamps, rolling an overnight shift's end into
 * the following day so a 22:00–06:00 block is one contiguous interval rather
 * than two fragments.
 */
export const shiftBoundsMs = (shift: ShiftTimes): [number, number] => {
  const day = dateToMs(shift.date);
  const start = day + timeToMinutes(shift.start_time) * 60_000;
  let end = day + timeToMinutes(shift.end_time) * 60_000;
  if (end <= start) end += DAY_MS;
  return [start, end];
};

/**
 * Minutes from start to end, overnight-aware.
 *
 * `<=` and not `<`: a shift whose end equals its start spans a full day, as in
 * `shiftBoundsMs` and the SQL fragments. For a cap this is the safe direction:
 * a zero-hour shift is invisible to every limit, so someone could hold any
 * number of them. The request schemas reject equal times, so the shape only
 * arrives by direct insert or a seed.
 */
export const spanMinutes = (shift: ShiftClock): number => {
  const start = timeToMinutes(shift.start_time);
  let end = timeToMinutes(shift.end_time);
  if (end <= start) end += 24 * 60;
  return end - start;
};

/**
 * Minutes worked in a shift, its break taken out: the unit every cap and every
 * total is computed in.
 *
 * WHY MINUTES AND NOT shiftHours. Hours rounded to a tenth used to be the
 * unit of the caps, and rounding per shift does not survive a sum: three
 * 2h40 shifts are exactly 8h, but 3 x 2.7 is 8.1h, so the validator flagged a
 * legal 8h day and the greedy refused the third shift, while CP-SAT — an
 * integer solver, which has to count minutes — staffed it (#834). Minutes are
 * exact for any "HH:MM" time and integral, so all three now add the same
 * numbers and agree by construction rather than by matching their rounding.
 */
export const shiftMinutes = (shift: ShiftClock): number => spanMinutes(shift) - (shift.break_minutes ?? 0);

/**
 * Whether `minutes` of work exceeds a cap expressed in hours.
 *
 * Compared in minutes so integer totals are never subject to float sums. The
 * tolerance only absorbs a cap whose minute value is not exact in binary
 * (7.3h is 437.99999...); a cap is never rounded in the worker's favour.
 */
export const exceedsHours = (minutes: number, capHours: number): boolean => minutes > capHours * 60 + 1e-6;

/** Minutes as an hours figure for messages, e.g. 510 → "8.5". */
export const formatHours = (minutes: number): string => String(Math.round((minutes / 60) * 100) / 100);

/**
 * Hours worked in a shift, rounded to one decimal — for DISPLAY and output
 * fields (an assignment's `hours`, a compliance message).
 *
 * Not for caps or totals: rounding each shift before summing drifts, which is
 * exactly the defect shiftMinutes exists to avoid.
 */
export const shiftHours = (shift: ShiftClock): number => Math.round((shiftMinutes(shift) / 60) * 10) / 10;
