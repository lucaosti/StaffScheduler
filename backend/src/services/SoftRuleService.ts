/**
 * The soft rules a schedule breaks: the engines may break them to keep a period
 * solvable, so a planner has to be told where they did (#1039).
 *
 * Judged on the live assignments, not kept from the last generation, so the
 * answer follows every change made by hand.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import type { SoftRuleBreach } from '@staff-scheduler/shared';
import {
  daysOffShortfalls,
  illegalTurnarounds,
  restShortfalls,
  shiftRotationViolations,
} from '../optimization/constraintValidator';
import { DAY_MS, dateToMs, formatHours, shiftMinutes } from '../optimization/shiftTime';
import { DateUtils } from '../utils';
import { inClause } from '../utils/sql';
import { AutoScheduleInputLoader } from './AutoScheduleInputLoader';
import { buildOptimizationProblem, type ScheduleInputs } from './autoScheduleProblem';

type Finding = Omit<SoftRuleBreach, 'userName'>;

/**
 * Who works less than the minimum weekly hours of their contract. A week is
 * judged only when all of it, Monday to Sunday, is inside the schedule and the
 * contract: part of one says nothing. Work on other schedules counts.
 */
const weeklyHoursShortfalls = (inputs: ScheduleInputs): Finding[] => {
  const shifts = new Map(inputs.shifts.map((s) => [String(s.id), { ...s, date: DateUtils.toDateString(s.date) }]));
  const first = dateToMs(DateUtils.toDateString(inputs.schedule.start_date));
  const last = dateToMs(DateUtils.toDateString(inputs.schedule.end_date));
  const weeks: number[] = [];
  const firstMonday = first + ((8 - new Date(first).getUTCDay()) % 7) * DAY_MS;
  for (let monday = firstMonday; monday + 6 * DAY_MS <= last; monday += 7 * DAY_MS) weeks.push(monday);

  return inputs.employees.flatMap(({ id }) => {
    const work = [
      ...inputs.held.filter((h) => h.employee_id === String(id)).map((h) => shifts.get(h.shift_id)!),
      ...(inputs.externalAssignmentsByUser.get(id) ?? []),
    ];
    return (inputs.contracts.get(id) ?? []).flatMap(({ from, to, minHoursPerWeek }) =>
      weeks
        .filter((monday) => dateToMs(from) <= monday && monday + 6 * DAY_MS <= dateToMs(to))
        .map((monday) => ({
          rule: 'weeklyHours' as const,
          userId: id,
          date: new Date(monday).toISOString().slice(0, 10),
          required: minHoursPerWeek ?? 0,
          minutes: work
            .filter(({ date }) => dateToMs(date) >= monday && dateToMs(date) < monday + 7 * DAY_MS)
            .reduce((sum, shift) => sum + shiftMinutes(shift), 0),
        }))
        .filter(({ minutes, required }) => minutes < required * 60)
        .map(({ minutes, ...finding }) => ({ ...finding, actual: Number(formatHours(minutes)) }))
    );
  });
};

/**
 * Every breach, rule by rule: among the people assigned on the schedule, except
 * for the weekly hours, where whoever got no shift at all is the furthest below.
 */
export const findSoftRuleBreaches = (inputs: ScheduleInputs): Finding[] => {
  const assignments = inputs.held.map((h) => ({ employeeId: h.employee_id, shiftId: h.shift_id }));
  const assigned = new Set(assignments.map((a) => a.employeeId));
  // Without `held`: the builder would turn a draft's assignments into outside work, and they are what is judged.
  const built = buildOptimizationProblem({ ...inputs, held: [] });
  const problem = { ...built, employees: built.employees.filter((e) => assigned.has(e.id)) };
  const shiftDates = new Map(problem.shifts.map((s) => [s.id, s.date]));

  // The windows roll day by day, so one bad week is in up to seven of them.
  const lastWindow = new Map<string, number>();
  const badWeeks = restShortfalls(problem, assignments).filter(({ employeeId, windowStart }) => {
    const start = dateToMs(windowStart);
    if (start < (lastWindow.get(employeeId) ?? 0) + 7 * DAY_MS) return false;
    lastWindow.set(employeeId, start);
    return true;
  });

  return [
    ...badWeeks.map((s) => ({
      rule: 'consecutiveDaysOff' as const,
      userId: Number(s.employeeId),
      date: s.windowStart,
      required: s.required,
      actual: s.longestRest,
    })),
    ...daysOffShortfalls(problem, assignments).map((s) => ({
      rule: 'daysOff' as const,
      userId: Number(s.employeeId),
      date: null,
      required: s.required,
      actual: s.actual,
    })),
    ...illegalTurnarounds(problem, assignments)
      // Two shifts of other schedules are not this one's to report.
      .filter((s) => shiftDates.has(s.nightShiftId) || shiftDates.has(s.nextShiftId))
      .map((s) => ({
        rule: 'restAfterNight' as const,
        userId: Number(s.employeeId),
        date: s.nextShiftDate,
        required: s.requiredHours,
        actual: s.restHours,
      })),
    ...shiftRotationViolations(problem, assignments).map((s) => ({
      rule: s.category === 'weekend' ? ('weekendsInARow' as const) : ('nightsInARow' as const),
      userId: Number(s.employeeId),
      date: null,
      required: s.threshold,
      actual: s.consecutivePeriods + 1, // this schedule too
    })),
    ...weeklyHoursShortfalls(inputs),
  ];
};

export class SoftRuleService {
  constructor(private pool: Pool) {}

  async listForSchedule(scheduleId: number): Promise<SoftRuleBreach[]> {
    const inputs = await new AutoScheduleInputLoader(this.pool).load(scheduleId);
    const findings = inputs ? findSoftRuleBreaches(inputs) : [];
    if (findings.length === 0) return [];
    const [people] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users
        WHERE id IN (${inClause([...new Set(findings.map((f) => f.userId))])})`
    );
    const names = new Map(people.map((p) => [p.id as number, p.name as string]));
    return findings.map((f) => ({ ...f, userName: names.get(f.userId)! }));
  }
}
