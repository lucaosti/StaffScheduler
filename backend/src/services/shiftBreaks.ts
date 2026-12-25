/**
 * The break of a shift, checked wherever a shift or a template is saved (#1339).
 *
 * The policy `required_break` compares the whole span of the shift, break
 * included: a shift from 9:00 to 15:30 with half an hour of break is longer
 * than six hours and has the break it needs.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection } from 'mysql2/promise';
import { ValidationError } from '../errors';
import { exceedsHours, shiftMinutes, spanMinutes, type ShiftClock } from '../optimization/shiftTime';
import { policyValues } from '../schemas';
import { PolicyService } from './PolicyService';

export const clockOf = (shift: { startTime: string; endTime: string; breakMinutes?: number }): ShiftClock => ({
  start_time: shift.startTime,
  end_time: shift.endTime,
  break_minutes: shift.breakMinutes,
});

export const assertBreaks = async (db: Pool | PoolConnection, shifts: ShiftClock[]): Promise<void> => {
  const { required_break: values = [] } = await new PolicyService(db).getGlobalValues(['required_break']);
  const rules = values.flatMap((value) => policyValues.required_break.safeParse(value).data ?? []);
  for (const shift of shifts) {
    if (shiftMinutes(shift) <= 0) throw new ValidationError('The break must be shorter than the shift');
    const missed = rules.find(
      ({ hours, minutes }) => exceedsHours(spanMinutes(shift), hours) && (shift.break_minutes ?? 0) < minutes
    );
    if (missed) {
      const times = `${shift.start_time.slice(0, 5)}-${shift.end_time.slice(0, 5)}`;
      throw new ValidationError(
        `The shift ${times} is longer than ${missed.hours} hours and needs a break of at least ${missed.minutes} minutes`
      );
    }
  }
};
