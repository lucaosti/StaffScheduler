/**
 * The hour categories of a set of punches.
 *
 * Times are built from local components, as the service sees them. The daylight
 * saving cases change something only in a zone that observes it: the CI runs
 * in Los Angeles and Auckland are the ones that exercise them.
 *
 * @author Luca Ostinelli
 */

import { Punch, workedHours } from '../utils/workedHours';

/** A punch in July 2026, where the 6th is a Monday. */
const punch = (day: number, start: number, hours: number, overrides: Partial<Punch> = {}): Punch => ({
  clockIn: new Date(2026, 6, day, start),
  clockOut: new Date(2026, 6, day, start, hours * 60),
  week: '202628',
  weeklyLimit: 40,
  counted: true,
  ...overrides,
});

describe('workedHours', () => {
  it('is all zeros without punches', () => {
    expect(workedHours([])).toEqual({ totalHours: 0, overtimeHours: 0, nightHours: 0, sundayHours: 0 });
  });

  it('counts a day shift as ordinary hours only', () => {
    expect(workedHours([punch(6, 9, 7.5)])).toEqual({ totalHours: 7.5, overtimeHours: 0, nightHours: 0, sundayHours: 0 });
  });

  it.each([
    ['across midnight', 6, 20, 8, 6],
    ['ending in the morning', 6, 22, 10, 8],
    ['starting before six', 6, 5, 8, 1],
    ['from six to ten in the evening', 6, 6, 16, 0],
  ])('counts the night hours of a shift %s', (_name, day, start, hours, night) => {
    expect(workedHours([punch(day, start, hours)])).toMatchObject({ totalHours: hours, nightHours: night });
  });

  it('counts only the part of a shift that falls on Sunday', () => {
    expect(workedHours([punch(11, 22, 8)]).sundayHours).toBe(6);
    expect(workedHours([punch(12, 22, 8)]).sundayHours).toBe(2);
  });

  it('counts as overtime what exceeds the weekly limit, week by week', () => {
    const week = [6, 7, 8, 9, 10].map((day) => punch(day, 8, 9));
    expect(workedHours(week)).toMatchObject({ totalHours: 45, overtimeHours: 5 });
    expect(workedHours([...week, punch(13, 8, 9, { week: '202629' })]).overtimeHours).toBe(5);
    expect(workedHours(week.map((p) => ({ ...p, weeklyLimit: 20 }))).overtimeHours).toBe(25);
  });

  it('lets an uncounted punch fill the week without counting its hours', () => {
    const earlier = [6, 7, 8, 9].map((day) => punch(day, 8, 9, { counted: false }));
    expect(workedHours([...earlier, punch(10, 8, 9)])).toMatchObject({ totalHours: 9, overtimeHours: 5 });
  });

  it.each([
    ['the United States', new Date(2026, 2, 7, 22), new Date(2026, 2, 8, 6)],
    ['the United States', new Date(2026, 9, 31, 22), new Date(2026, 10, 1, 6)],
    ['New Zealand', new Date(2026, 8, 26, 22), new Date(2026, 8, 27, 6)],
    ['New Zealand', new Date(2026, 3, 4, 22), new Date(2026, 3, 5, 6)],
  ])('counts elapsed time over a clock change in %s (%s)', (_country, clockIn, clockOut) => {
    const elapsed = (clockOut.getTime() - clockIn.getTime()) / 3_600_000;
    expect(workedHours([punch(1, 0, 0, { clockIn, clockOut })])).toMatchObject({
      totalHours: elapsed,
      nightHours: elapsed,
      sundayHours: elapsed - 2,
    });
  });
});
