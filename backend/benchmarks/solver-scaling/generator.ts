/**
 * Seeded, scalable scheduling instances for the solver-scaling benchmark.
 *
 * WHY A SECOND GENERATOR. `src/__tests__/helpers/scheduleGenerator.ts` draws
 * tiny adversarial instances (at most 6 employees, 8 shifts) built to land on
 * the boundaries the engines have got wrong. A scaling study needs the
 * opposite: instances that look like a real department's planning period at
 * any headcount, so that a time measured at 2 000 employees says something
 * about a 2 000-person department. The PRNG is shared with the test helper so
 * there is one definition of "seed N".
 *
 * SHAPE OF AN INSTANCE (one optimize() call = one department's period):
 * - The department is split into units of about UNIT_SIZE people (a ward, a
 *   team). Each unit runs the three classic shift types every day — early,
 *   late and night — as one shift row each, so the number of shift rows grows
 *   with headcount the way it does in practice, rather than a fixed three rows
 *   with ever larger min_staff.
 * - Eligibility comes from skills: every employee holds their own unit's
 *   skill and, with CROSS_TRAINED_SHARE, a neighbouring unit's. A real model
 *   is therefore sparse — each person can work about 1.3 units — and its size
 *   grows linearly with headcount and horizon. A dense variant (everyone
 *   eligible for everything) is available to show what happens without that.
 * - Demand is proportional to the unit's headcount (DEMAND_PER_HEAD), sized
 *   at roughly 80 % of contracted capacity so the instance is feasible but
 *   binding: rest, weekly and daily caps, consecutive days, unavailability and
 *   a night proficiency requirement all cut into it.
 * - Every hard-constraint family the engines model appears at least once:
 *   skills and levels, unavailability (scattered days and holiday blocks),
 *   weekly/daily caps, problem-wide minimum rest, max consecutive days,
 *   external work from the previous period, pairings, and preferences.
 *
 * Problem-wide rest only (`constraints.min_hours_between_shifts`): a
 * per-employee rest field exists on some branches and not others, and the
 * benchmark must feed every commit the same problem.
 */

import { createRng } from '../../src/__tests__/helpers/scheduleGenerator';
import { DAY_MS, dateToMs } from '../../src/optimization/shiftTime';
import type { Employee, OptimizationProblem, Preference, Shift } from '../../src/optimization/types';

export interface InstanceSpec {
  employees: number;
  days: number;
  seed: number;
  /** 'units' (default): skill-scoped eligibility. 'dense': everyone eligible everywhere. */
  profile?: 'units' | 'dense';
}

const UNIT_SIZE = 25;
const CROSS_TRAINED_SHARE = 0.3;
/** First day of every instance: a Monday, so weeks align with the horizon. */
const START_DATE = '2026-03-02';
const MIN_REST_HOURS = 11;

/*
 * Seats per head per day by shift type. Contracts below average ~34 h/week,
 * i.e. ~0.6 eight-hour shifts per head per day; 0.45 is ~75 % of that before
 * unavailability, which is a realistic planning load.
 */
const SHIFT_TYPES = [
  { code: 'E', start: '06:00', end: '14:00', demand: 0.19 },
  { code: 'L', start: '14:00', end: '22:00', demand: 0.16 },
  { code: 'N', start: '22:00', end: '06:00', demand: 0.1 },
] as const;

const WEEKLY_CAPS = [24, 32, 36, 40, 40];
const DAILY_CAPS = [8, 10, 12];
/** Night shifts need proficiency 2+ on the unit skill: juniors do not work nights alone. */
const NIGHT_MIN_LEVEL = 2;

const addDays = (date: string, days: number): string =>
  new Date(dateToMs(date) + days * DAY_MS).toISOString().slice(0, 10);

export const unitSkill = (unit: number): string => `unit-${unit}`;

export const generateScalingInstance = ({
  employees: headcount,
  days,
  seed,
  profile = 'units',
}: InstanceSpec): OptimizationProblem => {
  const rng = createRng(seed);
  const dates = Array.from({ length: days }, (_, d) => addDays(START_DATE, d));
  const unitCount = Math.max(1, Math.round(headcount / UNIT_SIZE));
  const dense = profile === 'dense';

  const employees: Employee[] = [];
  const membersByUnit: string[][] = Array.from({ length: unitCount }, () => []);
  for (let i = 0; i < headcount; i++) {
    const unit = i % unitCount;
    const units = [unit];
    if (unitCount > 1 && rng.chance(CROSS_TRAINED_SHARE)) units.push((unit + 1) % unitCount);
    const skills = units.map(unitSkill);
    const employee: Employee = {
      id: `e${i + 1}`,
      max_hours_per_week: rng.pick(WEEKLY_CAPS),
      contract_terms: [{ max_hours_per_day: rng.pick(DAILY_CAPS) }],
      max_consecutive_days: rng.int(5, 6),
      skills,
      skill_levels: Object.fromEntries(skills.map((s) => [s, rng.int(1, 5)])),
      unavailable_dates: [],
    };
    // Scattered days off (~6 %) plus, for one in ten, a holiday block.
    const off = new Set(dates.filter(() => rng.chance(0.06)));
    if (rng.chance(0.1)) {
      const from = rng.int(0, days - 1);
      for (let d = from; d < Math.min(days, from + rng.int(3, 7)); d++) off.add(dates[d]);
    }
    employee.unavailable_dates = [...off].sort();
    // Work carried in from the previous period: one or two early shifts on
    // the last days before the start. Small enough (16 h, 16 h apart) that it
    // can never breach a cap by itself, so no instance is over-committed by
    // construction — that is a separate engine path, not a scaling question.
    if (rng.chance(0.3)) {
      employee.existing_assignments = Array.from({ length: rng.int(1, 2) }, (_, k) => ({
        date: addDays(START_DATE, -1 - k),
        start_time: '06:00',
        end_time: '14:00',
      }));
    }
    employees.push(employee);
    membersByUnit[unit].push(employee.id);
  }

  const shifts: Shift[] = [];
  const nightShiftIds: string[][] = Array.from({ length: unitCount }, () => []);
  const earlyShiftIds: string[][] = Array.from({ length: unitCount }, () => []);
  for (let unit = 0; unit < unitCount; unit++) {
    const heads = membersByUnit[unit].length;
    for (const date of dates) {
      for (const type of SHIFT_TYPES) {
        const min = Math.max(1, Math.round(heads * type.demand));
        const shift: Shift = {
          id: `u${unit}-${date}-${type.code}`,
          date,
          start_time: type.start,
          end_time: type.end,
          min_staff: min,
          max_staff: min + Math.max(1, Math.round(min * 0.25)),
        };
        if (!dense) {
          shift.required_skills = [unitSkill(unit)];
          if (type.code === 'N') shift.required_skill_levels = { [unitSkill(unit)]: NIGHT_MIN_LEVEL };
        }
        shifts.push(shift);
        (type.code === 'N' ? nightShiftIds : earlyShiftIds)[unit].push(shift.id);
      }
    }
  }

  // Preferences: a third of staff state one. Avoiding nights and preferring
  // earlies are the common real cases; both name the employee's own unit.
  const preferences: Record<string, Preference> = {};
  for (let i = 0; i < headcount; i++) {
    if (!rng.chance(0.33)) continue;
    const unit = i % unitCount;
    const avoidNights = rng.chance(0.5);
    preferences[employees[i].id] = {
      employee_id: employees[i].id,
      preferred_shifts: avoidNights ? [] : earlyShiftIds[unit],
      avoid_shifts: avoidNights ? nightShiftIds[unit] : [],
    };
  }

  // Pairings within a unit: one in five units keeps two people apart, one in
  // ten has a trainee who may only work alongside a mentor.
  const pairings: NonNullable<OptimizationProblem['pairings']> = [];
  for (const members of membersByUnit) {
    if (members.length < 4) continue;
    if (rng.chance(0.2)) pairings.push({ employee_id: members[0], other_id: members[1], kind: 'apart' });
    if (rng.chance(0.1)) pairings.push({ employee_id: members[2], other_id: members[3], kind: 'requires' });
  }

  return {
    shifts,
    employees,
    preferences,
    pairings,
    constraints: { min_hours_between_shifts: MIN_REST_HOURS },
  };
};

/** Seats a perfect schedule fills: the sum of min_staff. */
export const seatCount = (problem: OptimizationProblem): number =>
  problem.shifts.reduce((sum, s) => sum + s.min_staff, 0);
