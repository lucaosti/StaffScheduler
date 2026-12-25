/**
 * Placing people on shifts: the locks every writer takes first, and the one
 * check of whether the people it places still fit (#987).
 *
 * A check is only sound if nobody can book the same person between its reads
 * and the commit. So a writer locks first and only then reads: under REPEATABLE
 * READ the first plain read fixes what the transaction sees, and it must
 * include what the previous holder committed.
 *
 * THE LOCK ORDER, for every transaction that writes schedules, shifts or
 * assignments (#1260). Two writers that keep it cannot wait for each other:
 *
 *   1. the shifts, by id, then their schedules, by id (`lockOpenShifts`)
 *   2. the people, by id (`lockPersons`)
 *   3. the assignments, and only then plain reads
 *
 * Whoever changes a schedule itself (publish, archive, edit) starts at the
 * schedule and never locks one of its shifts afterwards, not even through a
 * JOIN in an UPDATE or DELETE. Whoever adds shifts also starts at the schedule:
 * nobody else can hold a row that is not committed yet. One exception: an edit
 * that moves a shift learns its people from the assignments, so it locks those
 * first. `withTransaction` runs again what still loses, as an absence approved
 * at that moment may.
 *
 * Placements are judged together, in time order, each against the work a person
 * already holds plus the placements accepted before it. Every rule is an upper
 * bound or a minimum gap, so leaving out the refused ones leaves a legal whole.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ABSENT_SQL, ACTIVE_ASSIGNMENT, inClause, UNPUBLISHED_SQL } from '../utils/sql';
import { PlacementRefusedError } from '../errors';
import { averageReachDays, countedMinutes } from '../optimization/averageHours';
import { DAY_MS, dateToMs, shiftBoundsMs, type ShiftTimes } from '../optimization/shiftTime';
import { checkCompliance, type ComplianceViolation } from './ComplianceEngine';
import { readLeaveDays } from './leaveDays';
import { LACKS_POLICY_SKILL_SQL, LACKS_REQUIRED_SKILL_SQL } from './requiredSkills';
import { WorkingTimeLimitsService, type WorkingTimeLimits } from './WorkingTimeLimitsService';

export interface Placement {
  userId: number;
  shiftId: number;
}

type Violation =
  | ComplianceViolation
  | {
      code:
        | 'SHIFT_GONE'
        | 'SHIFT_CANCELLED'
        | 'NOT_ACTIVE'
        | 'ALREADY_ASSIGNED'
        | 'SHIFT_FULL'
        | 'ABSENT'
        | 'MISSING_SKILL'
        | 'SKILL_POLICY'
        | 'OVERLAP';
      message: string;
    };

export interface Refusal extends Placement {
  /** The first violation in words, naming the person and the shift. */
  message: string;
  violations: Violation[];
}

interface Context {
  /** Assignments the change moves, by id: they neither count as work nor take a new seat. */
  moving?: number[];
  /**
   * The placements are a plan for this schedule. Unpublished schedules of the
   * same department are alternatives to it, so work on them does not count,
   * except on its chosen predecessor. `replaces`: the plan takes the place of
   * everything the schedule holds now but the shifts already worked.
   */
  plan?: { scheduleId: number; replaces: boolean };
  /** What was wrong before the change: only what is new, or worse, is refused. */
  before?: Refusal[];
  /** The placements are choices, not made together: one that fits takes no seat or time from the next. */
  choices?: boolean;
  /** Assignments of the people placed, by id, of which each gives one back: it fits when giving one of them makes it fit. */
  givesBack?: number[];
}

/** ComplianceEngine's lookback and lookahead around a shift, in days. */
const WINDOW_DAYS = 14;

const keyOf = (p: Placement): string => `${p.shiftId}:${p.userId}`;

const timesOf = (row: RowDataPacket): ShiftTimes => ({
  date: row.date,
  start_time: row.start_time,
  end_time: row.end_time,
  break_minutes: row.break_minutes,
});

const candidateOf = (shift: ShiftTimes) => ({
  date: shift.date,
  startTime: shift.start_time,
  endTime: shift.end_time,
  breakMinutes: shift.break_minutes,
});

/** Work a person holds; `id` is its assignment, absent for a placement accepted in this check. */
type Held = ShiftTimes & { id?: number };

const append = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  map.set(key, [...(map.get(key) ?? []), value]);
};

/** Locks people. Returns the active ones. */
export const lockPersons = async (conn: PoolConnection, userIds: number[]): Promise<number[]> => {
  const [rows] = await conn.execute<RowDataPacket[]>(
    `SELECT id FROM users WHERE id IN (${inClause(userIds)}) AND is_active = 1 ORDER BY id FOR UPDATE`
  );
  return rows.map((row) => row.id as number);
};

const readShifts = async (db: Pool | PoolConnection, shiftIds: number[]) => {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT id, date, start_time, end_time, break_minutes, max_staff, status
       -- placement: the shifts
       FROM shifts WHERE id IN (${inClause(shiftIds)})`
  );
  return new Map(rows.map((row) => [Number(row.id), { ...timesOf(row), maxStaff: Number(row.max_staff), cancelled: row.status === 'cancelled' }]));
};

/** The active people among `placements` with what keeps each from their shift, by `keyOf`. */
const readPeople = async (
  db: Pool | PoolConnection,
  placements: Placement[]
): Promise<Map<string, RowDataPacket>> => {
  const byShift = new Map<number, number[]>();
  for (const p of placements) append(byShift, p.shiftId, p.userId);
  const people = new Map<string, RowDataPacket>();
  for (const [shiftId, userIds] of byShift) {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name,
              ${ABSENT_SQL} AS absent,
              ${LACKS_REQUIRED_SKILL_SQL} AS unskilled,
              ${LACKS_POLICY_SKILL_SQL} AS barred
         FROM users u
         JOIN shifts s ON s.id = ?
        WHERE u.is_active = 1 AND u.id IN (${inClause(userIds)})`,
      [shiftId]
    );
    for (const row of rows) people.set(keyOf({ shiftId, userId: Number(row.id) }), row);
  }
  return people;
};

/** Who is already on each shift, whatever the status, apart from what the change moves, reopens or replaces. */
const readSeats = async (
  db: Pool | PoolConnection,
  shiftIds: number[],
  { moving, plan }: Context
): Promise<Map<number, RowDataPacket[]>> => {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT id, shift_id, user_id, status
       -- placement: the seats taken
       FROM shift_assignments WHERE shift_id IN (${inClause(shiftIds)})`
  );
  const seats = new Map<number, RowDataPacket[]>();
  for (const row of rows) {
    // A new assignment reopens the person's cancelled row (#1169); a moved one would collide with it.
    const reopened = row.status === 'cancelled' && !moving;
    const replaced = plan?.replaces && row.status !== 'completed';
    if (!reopened && !replaced && !moving?.includes(row.id)) append(seats, Number(row.shift_id), row);
  }
  return seats;
};

/** Every active assignment of `userIds` from `reach` days before `first` to as many after `last`, by person. */
const readWork = async (
  db: Pool | PoolConnection,
  userIds: number[],
  [first, last]: [string, string],
  reach: number,
  { moving = [], plan }: Context
): Promise<Map<number, Held[]>> => {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT sa.id, sa.user_id, s.date, s.start_time, s.end_time, s.break_minutes
       -- placement: the work people hold
       FROM shift_assignments sa
       JOIN shifts s ON s.id = sa.shift_id
       JOIN schedules sc ON sc.id = s.schedule_id
       LEFT JOIN schedules plan ON plan.id = ?
      WHERE sa.user_id IN (${inClause(userIds)})
        AND ${ACTIVE_ASSIGNMENT}
        AND s.date BETWEEN DATE_SUB(?, INTERVAL ${reach} DAY) AND DATE_ADD(?, INTERVAL ${reach} DAY)
        ${moving.length > 0 ? `AND sa.id NOT IN (${inClause(moving)})` : ''}
        AND (sc.id <> ? OR sa.status = 'completed')
        AND NOT (plan.id IS NOT NULL
                 AND sc.department_id = plan.department_id
                 AND sc.id <> plan.id
                 AND NOT (sc.id <=> plan.previous_schedule_id)
                 AND ${UNPUBLISHED_SQL})`,
    [plan?.scheduleId ?? 0, first, last, plan?.replaces ? plan.scheduleId : 0]
  );
  const work = new Map<number, Held[]>();
  for (const row of rows) append(work, Number(row.user_id), { ...timesOf(row), id: Number(row.id) });
  return work;
};

/** Each person's limits on the dates they are placed, resolved as for a manual assignment. */
const readLimits = async (
  db: Pool | PoolConnection,
  placements: Placement[],
  shifts: Map<number, ShiftTimes>
): Promise<Map<string, Map<number, WorkingTimeLimits>>> => {
  const byDate = new Map<string, Set<number>>();
  for (const p of placements) {
    const { date } = shifts.get(p.shiftId)!;
    byDate.set(date, (byDate.get(date) ?? new Set()).add(p.userId));
  }
  const resolver = new WorkingTimeLimitsService(db);
  const limits = new Map<string, Map<number, WorkingTimeLimits>>();
  for (const [date, userIds] of byDate) limits.set(date, (await resolver.resolve([...userIds], date, date)).limits);
  return limits;
};

const overlap = (a: ShiftTimes, b: ShiftTimes): boolean => {
  const [aStart, aEnd] = shiftBoundsMs(a);
  const [bStart, bEnd] = shiftBoundsMs(b);
  return aStart < bEnd && aEnd > bStart;
};

const describeShift = (shift: ShiftTimes): string =>
  `${shift.date} ${shift.start_time.slice(0, 5)}-${shift.end_time.slice(0, 5)}`;

/** How far past its limit a working-time violation is; 0 for a rule that is only kept or broken. */
const excessOf = (violation: Violation): number => {
  if (!('details' in violation)) return 0;
  const { consecutiveDays, restHours, totalHours, limit } = violation.details;
  return Math.abs(Number(consecutiveDays ?? restHours ?? totalHours) - Number(limit));
};

/** Whether `violation` was there before, as bad as now. An overlap is the same one only with the same shift. */
const wasThere = (violation: Violation, before: Violation[]): boolean =>
  before.some(
    (old) =>
      old.code === violation.code &&
      (old.code !== 'OVERLAP' || old.message === violation.message) &&
      excessOf(old) >= excessOf(violation)
  );

/** The placements that no longer fit, and why. */
export const findUnplaceable = async (
  db: Pool | PoolConnection,
  placements: Placement[],
  context: Context = {}
): Promise<Refusal[]> => {
  if (placements.length === 0) return [];
  const shifts = await readShifts(db, [...new Set(placements.map((p) => p.shiftId))]);
  const refused: Refusal[] = placements
    .filter((p) => !shifts.has(p.shiftId))
    .map((p): Refusal => {
      const message = `Shift ${p.shiftId} no longer exists`;
      return { ...p, message, violations: [{ code: 'SHIFT_GONE', message }] };
    });

  const candidates = placements
    .filter((p) => shifts.has(p.shiftId))
    .map((p) => ({ ...p, shift: shifts.get(p.shiftId)! }))
    .sort(
      (a, b) =>
        a.shift.date.localeCompare(b.shift.date) ||
        a.shift.start_time.localeCompare(b.shift.start_time) ||
        a.shiftId - b.shiftId ||
        a.userId - b.userId
    );
  if (candidates.length === 0) return refused;

  const people = await readPeople(db, candidates);
  const seats = await readSeats(db, [...shifts.keys()], context);
  const limits = await readLimits(db, candidates, shifts);
  const userIds = [...new Set(candidates.map((c) => c.userId))];
  const span: [string, string] = [candidates[0].shift.date, candidates[candidates.length - 1].shift.date];
  // The same for everyone on every day: only a global policy sets it.
  const averageLimits = limits.get(span[0])!.get(candidates[0].userId)!.averageHours ?? [];
  const averageReach = averageReachDays(averageLimits);
  const work = await readWork(db, userIds, span, Math.max(WINDOW_DAYS, averageReach), context);
  const leave = averageReach > 0 ? await readLeaveDays(db, userIds, ...span, averageReach) : new Map<number, string[]>();
  const addsSeats = !context.moving;
  const accepted = new Map<number, number>();
  const before = new Map(context.before?.map((refusal) => [keyOf(refusal), refusal.violations]));

  const violationsOf = ({ userId, shiftId, shift }: (typeof candidates)[number], held: Held[]): Violation[] => {
    const person = people.get(keyOf({ userId, shiftId }));
    if (!person) return [{ code: 'NOT_ACTIVE', message: 'the account is not active' }];
    if (shift.cancelled) return [{ code: 'SHIFT_CANCELLED', message: 'it is cancelled' }];
    const taken = seats.get(shiftId) ?? [];
    const own = taken.find((row) => row.user_id === userId);
    if (own) return [{ code: 'ALREADY_ASSIGNED', message: `there is already a ${own.status} assignment for them on it` }];
    const violations: Violation[] = [];
    if (addsSeats && taken.length + (accepted.get(shiftId) ?? 0) >= shift.maxStaff) {
      violations.push({ code: 'SHIFT_FULL', message: 'it is already at maximum capacity' });
    }
    if (person.absent) violations.push({ code: 'ABSENT', message: 'they are absent at that time' });
    if (person.unskilled) {
      violations.push({ code: 'MISSING_SKILL', message: 'they lack a required skill that day, or hold it at too low a level' });
    }
    for (const clash of held.filter((other) => overlap(shift, other))) {
      violations.push({ code: 'OVERLAP', message: `it overlaps their shift on ${describeShift(clash)}` });
    }
    // After what no exception can waive, so nobody asks for one in vain.
    if (person.barred) {
      violations.push({ code: 'SKILL_POLICY', message: 'a policy requires a skill they do not hold that day' });
    }
    const compliance = checkCompliance({
      candidate: candidateOf(shift),
      existing: held
        .filter((other) => Math.abs(dateToMs(other.date) - dateToMs(shift.date)) <= WINDOW_DAYS * DAY_MS)
        .map((other, id) => ({ ...candidateOf(other), id })),
      policy: limits.get(shift.date)!.get(userId)!,
      averages: averageLimits.map((limit) => ({ ...limit, counted: countedMinutes(limit, held, leave.get(userId)) })),
    });
    return [...violations, ...compliance.violations];
  };

  for (const candidate of candidates) {
    const { userId, shiftId, shift } = candidate;
    // Worked since the plan was made: it stays as it is, and is already counted.
    if (context.plan?.replaces && seats.get(shiftId)?.some((row) => row.user_id === userId)) continue;
    const known = before.get(keyOf(candidate)) ?? [];
    const held = work.get(userId) ?? [];
    const violations = violationsOf(candidate, held).filter((violation) => !wasThere(violation, known));
    const fitsGivingOneBack = () =>
      held.some(
        (given) =>
          context.givesBack?.includes(given.id!) &&
          violationsOf(candidate, held.filter((other) => other !== given)).length === 0
      );
    if (violations.length > 0 && !fitsGivingOneBack()) {
      const who = people.get(keyOf(candidate))?.name ?? `User ${userId}`;
      const message = `${who} cannot take the shift on ${describeShift(shift)}: ${violations[0].message}`;
      refused.push({ userId, shiftId, message, violations });
    } else if (!context.choices) {
      append(work, userId, shift);
      accepted.set(shiftId, (accepted.get(shiftId) ?? 0) + 1);
    }
  }
  return refused;
};

/** Refuses the whole change, with 409, when any of its placements no longer fits. */
export const assertPlaceable = async (
  conn: PoolConnection,
  placements: Placement[],
  context: Context = {}
): Promise<void> => {
  const [refusal] = await findUnplaceable(conn, placements, context);
  if (refusal) throw new PlacementRefusedError(refusal.message, refusal.userId, refusal.violations);
};
