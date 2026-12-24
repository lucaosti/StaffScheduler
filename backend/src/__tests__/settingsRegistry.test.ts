/**
 * Reading the numeric settings of a category.
 *
 * @author Luca Ostinelli
 */

import type { Pool } from 'mysql2/promise';
import { readNumbers } from '../services/settingsRegistry';

const poolWith = (rows: Array<{ key: string; value: string | null }>) =>
  ({ execute: jest.fn().mockResolvedValue([rows, null]) }) as unknown as Pool;

const LATE = 'late_clock_in_grace_minutes';

describe('readNumbers', () => {
  it('gives the default of every setting without a row', async () => {
    expect(await readNumbers(poolWith([]), 'scheduling')).toEqual({
      'scheduling.max_hours_per_week': 40,
      'scheduling.max_consecutive_days': 5,
      'scheduling.min_hours_between_shifts': 8,
    });
  });

  it('keeps every record when a retention period is missing or unusable', async () => {
    expect(await readNumbers(poolWith([{ key: 'attendance_months', value: '1.5' }]), 'privacy')).toEqual({
      'privacy.notifications_months': 0,
      'privacy.attendance_months': 0,
      'privacy.time_off_months': 0,
    });
  });

  // A grace of zero used to read as "not set" and became ten minutes.
  it.each([
    ['30', 30],
    ['0', 0],
    ['soon', 10],
    ['', 10],
    [null, 10],
  ])('reads %p as %p', async (value, expected) => {
    const numbers = await readNumbers(poolWith([{ key: LATE, value }]), 'attendance');
    expect(numbers[`attendance.${LATE}`]).toBe(expected);
  });
});
