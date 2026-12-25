/**
 * Reusable SQL fragments for expressions that must not be re-derived per query.
 *
 * WHY A MODULE OF SQL STRINGS RATHER THAN A QUERY BUILDER. The project uses raw
 * parameterised SQL deliberately — no ORM — so the alternative to sharing a
 * fragment is retyping the expression at every call site. That is exactly how
 * shift duration came to be computed three different ways: `ReportsService`
 * handled shifts crossing midnight with a CASE, the two dashboard aggregates
 * did not and produced NEGATIVE hours for them, and the optimizer had its own
 * TypeScript version. A named constant is not abstraction for its own sake
 * here; it is the difference between one definition and several that disagree.
 *
 * These are fragments, never whole statements. The SQL expressions here
 * interpolate no user input; `inClause` and `limitOffsetClause` are the two
 * exceptions and exist precisely to make them safe by construction rather than
 * by each caller arguing that its own values are trustworthy.
 *
 * @author Luca Ostinelli
 */

import { ValidationError } from '../errors';

/**
 * Hours worked in a shift, overnight-aware and with its break taken out, for a
 * `shifts` row aliased `s`. Counterpart of `shiftMinutes`.
 *
 * A shift is a DATE plus two TIME columns, so a 22:00–06:00 block has
 * `end_time < start_time`. The obvious expression —
 * `TIMESTAMPDIFF(HOUR, CONCAT(s.date,' ',s.start_time), CONCAT(s.date,' ',s.end_time))` —
 * pins both ends to the same calendar day and therefore returns **-16** for
 * that shift. Summed over a month it silently subtracts from total hours, and
 * multiplied by an hourly rate it subtracts from labour cost: the figures stay
 * plausible while being wrong, which is worse than an obvious failure.
 *
 * Computed in seconds and divided rather than with `TIMESTAMPDIFF(HOUR, ...)`,
 * because the latter TRUNCATES toward zero — a 7.5-hour shift would count as 7,
 * losing half an hour per shift across every report.
 */
export const SHIFT_HOURS_SQL = `(
  (TIME_TO_SEC(TIMEDIFF(s.end_time, s.start_time))
    + IF(s.end_time <= s.start_time, 86400, 0) - s.break_minutes * 60) / 3600
)`;

/**
 * Absolute end timestamp of a shift row, rolling an overnight end
 * into the following day. Counterpart of `DateUtils.shiftBounds` for use inside
 * a query, where reconstructing the interval in application code would mean
 * fetching every candidate row first.
 */
export const shiftAbsEnd = (shift = 's'): string => `(
  TIMESTAMP(${shift}.date, ${shift}.start_time)
  + INTERVAL (
      TIME_TO_SEC(TIMEDIFF(${shift}.end_time, ${shift}.start_time))
      + IF(${shift}.end_time <= ${shift}.start_time, 86400, 0)
    ) SECOND
)`;

/**
 * True for a `schedules` row aliased `sc` that was never published: a draft, or
 * a draft that was archived. `published_at` records that it once went live.
 */
export const UNPUBLISHED_SQL =
  "(sc.status = 'draft' OR (sc.status = 'archived' AND sc.published_at IS NULL))";

/**
 * True for a shift that is still to be worked. Only a query that starts from the
 * shifts needs it: cancelling a shift cancels the assignments on it.
 */
export const liveShift = (shift = 's'): string => `${shift}.status <> 'cancelled'`;

/**
 * A safe `IN (...)` list from ids that must be integers.
 *
 * WHY INTERPOLATION AT ALL. An `IN` list cannot be one bound parameter — the
 * placeholder count depends on the list length — so the choice is between
 * building `?, ?, ?` per call or interpolating validated integers. Both are
 * fine; what is not fine is what the codebase actually had: SIX call sites
 * interpolating `ids.join(',')`, of which exactly ONE checked the ids were
 * integers.
 *
 * Each of the other five was safe by PROVENANCE — "these came from a SELECT",
 * "these are the caller's resolved org-unit scope" — and provenance is an
 * argument that has to be re-made, correctly, at every new call site, by
 * someone who may not know it is load-bearing. One of the five was already
 * weaker than the others: the replan-proposal ids come from a JSON column,
 * where nothing in the schema or the type system constrains what was stored.
 *
 * THROWS RATHER THAN FILTERS. Silently dropping an id would narrow a query
 * without saying so — and one of the call sites is a DELETE, where a quietly
 * shorter list means the wrong rows survive. An empty list throws for the same
 * reason it must never be reached: `IN ()` is a syntax error, so a caller that
 * can produce an empty set has to decide what empty MEANS before asking, and
 * every current caller does.
 */
export const inClause = (ids: Array<number | string>): string => {
  if (ids.length === 0) {
    throw new Error('inClause called with no ids; the caller must handle the empty case');
  }
  const safe = ids.map((id) => Number(id));
  if (!safe.every((id) => Number.isInteger(id))) {
    throw new Error('inClause called with a non-integer id');
  }
  return safe.join(',');
};

/** First and last name of the person a column refers to; null when it refers to nobody. */
export const personNameSql = (column: string): string =>
  `(SELECT CONCAT(p.first_name, ' ', p.last_name) FROM users p WHERE p.id = ${column})`;

/** Rows per page when a caller names none, and the most a page may hold. */
export const PAGE_SIZE_DEFAULT = 25;
export const PAGE_SIZE_MAX = 200;

/**
 * Rows an unpaginated listing may return before it refuses: enough for any
 * plausible department and period, far below what strains the memory.
 */
const MAX_UNPAGINATED_ROWS = 5000;

/** One row more than allowed, so that `assertNotCut` can tell a full list from a longer one. */
export const UNPAGINATED_LIMIT = `LIMIT ${MAX_UNPAGINATED_ROWS + 1}`;

/**
 * Refuses a list read with `UNPAGINATED_LIMIT` that has more rows than allowed:
 * a list cut short looks complete, and hides what is missing from it.
 */
export const assertNotCut = (rows: unknown[], what: string): void => {
  if (rows.length > MAX_UNPAGINATED_ROWS) {
    throw new ValidationError(
      `Too many ${what} match this query (more than ${MAX_UNPAGINATED_ROWS}). Narrow the filters.`
    );
  }
};

/**
 * A safe `LIMIT n OFFSET m` for a paginated SELECT.
 *
 * WHY NOT PLACEHOLDERS. `pool.execute()` uses MySQL's binary prepared-statement
 * protocol, and mysqld rejects a bound LIMIT/OFFSET from mysql2 with
 * ER_WRONG_ARGUMENTS ("Incorrect arguments to mysqld_stmt_execute"). Every
 * listing that appended `LIMIT ? OFFSET ?` therefore answered 200 unpaginated
 * and 500 the moment a client asked for a page (#824) — while the mocked unit
 * tests, which only checked the bound values, passed. The alternatives were
 * rejected: `pool.query()` would give up server-side preparation for the whole
 * statement just to dodge two values, and binding them as strings leans on the
 * server's type derivation for prepared statements, which MySQL 8.0.22
 * changed once already.
 *
 * WHY INLINING IS SAFE. The rendered numbers are produced HERE, from
 * `Math.trunc` of a value proven to be a finite `number`, then clamped — never
 * a string a caller handed over. A non-number (something that slipped past the
 * type system), NaN or Infinity falls back to the default rather than throwing:
 * unlike `inClause`, where dropping an id would silently change WHICH rows a
 * DELETE touches, a malformed page window only changes how many rows a read
 * returns, and every caller already clamped before this helper existed. The
 * offset is capped at MAX_SAFE_INTEGER because `String(1e21)` is "1e+21",
 * which would be a syntax error rather than a page.
 *
 * ONE IMPLEMENTATION. Each service used to clamp and inline on its own (audit
 * log, notifications, webhook deliveries) or not at all (the
 * five #824 listings); the bounds are the only thing that legitimately differs
 * between them, so they are the only parameter.
 *
 * `bounds` ARE TRUSTED. They are internal integer constants chosen in code
 * (`AUDIT_PAGE_BOUNDS` and the like), never derived from a request, and are
 * not re-validated: only `window` carries caller input.
 */
export const limitOffsetClause = (
  window: { limit?: number; offset?: number },
  bounds: { defaultLimit: number; maxLimit: number } = {
    defaultLimit: PAGE_SIZE_DEFAULT,
    maxLimit: PAGE_SIZE_MAX,
  }
): string => {
  const finite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);
  const limit = finite(window.limit)
    ? Math.min(bounds.maxLimit, Math.max(1, Math.trunc(window.limit)))
    : bounds.defaultLimit;
  const offset = finite(window.offset)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(window.offset)))
    : 0;
  return `LIMIT ${limit} OFFSET ${offset}`;
};

/**
 * True for an absence row aliased `un` that keeps its person off the shift or
 * on-call period aliased `s`: that starts on one of its days and, when the
 * absence takes only some hours of the day, overlaps them.
 */
export const UNAVAILABLE_FOR_SHIFT_SQL = `(
  s.date BETWEEN un.start_date AND un.end_date
  AND (un.start_time IS NULL
    OR (s.start_time < un.end_time AND (s.end_time > un.start_time OR s.end_time <= s.start_time)))
)`;

/** True when an absence keeps the person aliased `u` off the row aliased `s`; what runs overnight counts on the day it starts. */
export const ABSENT_SQL = `EXISTS (
  SELECT 1 FROM user_unavailability un WHERE un.user_id = u.id AND ${UNAVAILABLE_FOR_SHIFT_SQL})`;

/**
 * True for a shift row aliased `s` that overlaps the time given in SQL: the
 * date it starts on, its start and its end as `shiftAbsEnd` counts it.
 */
export const overlapsShift = (date: string, start: string, end: string): string => `(
  -- Sargable pre-filter: no shift exceeds 24h, so only the adjacent days can
  -- overlap. Keeps the index on the date usable ahead of the exact test below.
  s.date BETWEEN DATE_SUB(${date}, INTERVAL 1 DAY) AND DATE_ADD(${date}, INTERVAL 1 DAY)
  -- Half-open overlap in absolute time, overnight-aware on both sides.
  AND ${shiftAbsEnd()} > ${start}
  AND TIMESTAMP(s.date, s.start_time) < ${end}
)`;

/**
 * Which assignments count, for a `shift_assignments` row aliased `sa`.
 *
 * Active ones take a place on the shift and the person's time: a completed
 * shift still counts toward rest, hours and capacity. Worked ones are hours to
 * report and pay: a pending shift may still be declined.
 */
export const ACTIVE_ASSIGNMENT = "sa.status IN ('pending', 'confirmed', 'completed')";
export const WORKED_ASSIGNMENT = "sa.status IN ('confirmed', 'completed')";

/**
 * People on a shift aliased `s`. A subquery and not a join with GROUP BY, so
 * that a list counts for the rows of its page alone, not for the whole history.
 */
export const ASSIGNED_STAFF_SQL =
  `(SELECT COUNT(*) FROM shift_assignments sa WHERE sa.shift_id = s.id AND ${ACTIVE_ASSIGNMENT})`;

/**
 * Live shifts of a schedule aliased `s`, and the people on them. For one
 * schedule only: over a list it reads the whole history (#1356).
 */
export const SCHEDULE_TOTALS_SQL = `
  (SELECT COUNT(*) FROM shifts sh WHERE sh.schedule_id = s.id AND ${liveShift('sh')}) AS total_shifts,
  (SELECT COUNT(*) FROM shifts sh JOIN shift_assignments sa ON sa.shift_id = sh.id
    WHERE sh.schedule_id = s.id AND ${liveShift('sh')} AND ${ACTIVE_ASSIGNMENT}) AS total_assignments`;

/** Whether the shift `s` still has fewer people than it needs. */
export const SHORT_OF_PEOPLE_SQL = `s.min_staff > ${ASSIGNED_STAFF_SQL}`;
