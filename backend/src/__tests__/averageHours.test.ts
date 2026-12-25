/** The limit on average weekly hours: which windows count, and how leave counts in them. */

import {
  addToLoad,
  averageHoursBreach,
  averageReachDays,
  countedMinutes,
  dayLoad,
} from '../optimization/averageHours';

const LIMIT = { hours: 48, weeks: 2 };
const day = (n: number): string => new Date(Date.UTC(2026, 2, 2 + n)).toISOString().slice(0, 10);
const tenHours = (n: number) => ({ date: day(n), start_time: '08:00', end_time: '18:00' });
const loadOf = (days: number[], leave: number[] = []) =>
  dayLoad(countedMinutes(LIMIT, days.map(tenHours), leave.map(day)));

describe('averageHoursBreach', () => {
  it('allows a week above the average when the other weeks make up for it', () => {
    // 60 h, then 30 h: 45 h a week.
    expect(averageHoursBreach(LIMIT, loadOf([0, 1, 2, 3, 4, 5, 7, 8]), day(9), 600)).toBeNull();
  });

  it('allows the limit itself and refuses one minute more', () => {
    const load = loadOf([0, 1, 2, 3, 4, 5, 7, 8]);
    expect(averageHoursBreach(LIMIT, load, day(9), 16 * 60)).toBeNull();
    expect(averageHoursBreach(LIMIT, load, day(9), 16 * 60 + 1)).toBeCloseTo(48.01, 2);
  });

  it.each([
    ['before', [0, 1, 2, 3, 4, 5, 9, 10, 11], 12],
    ['after', [9, 10, 11, 12, 16, 17, 18, 19, 20], 7],
  ])('counts the work %s the date', (_when, worked, date) => {
    expect(averageHoursBreach(LIMIT, loadOf(worked), day(date), 600)).toBe(50);
  });

  it('ignores work that shares no window with the date', () => {
    const load = loadOf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(averageHoursBreach(LIMIT, load, day(9))).toBe(50);
    expect(averageHoursBreach(LIMIT, load, day(23))).toBeNull();
  });

  it('gives no room for longer weeks in exchange for leave', () => {
    // 50 h in the week that is not leave.
    expect(averageHoursBreach(LIMIT, loadOf([0, 1, 2, 3]), day(4), 600)).toBeNull();
    expect(averageHoursBreach(LIMIT, loadOf([0, 1, 2, 3], [7, 8, 9, 10, 11, 12, 13]), day(4), 600)).toBeCloseTo(49, 6);
  });

  it('counts a shift added to the load', () => {
    const load = loadOf([0, 1, 2, 3, 4, 5, 7, 8]);
    addToLoad(load, tenHours(9));
    addToLoad(load, { date: day(9), start_time: '20:00', end_time: '03:00' });
    expect(averageHoursBreach(LIMIT, load, day(9))).toBe(48.5);
  });
});

describe('averageReachDays', () => {
  it('reaches as far as the longest window, and nowhere without a limit', () => {
    expect(averageReachDays()).toBe(0);
    expect(averageReachDays([LIMIT, { hours: 48, weeks: 17 }])).toBe(118);
  });
});
