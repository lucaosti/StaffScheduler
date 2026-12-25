/** The break of a shift: how it shortens the hours, and when a policy requires it (#1339). */

import { shiftBoundsMs, shiftHours, shiftMinutes } from '../optimization/shiftTime';
import { assertBreaks } from '../services/shiftBreaks';

const clock = (start_time: string, end_time: string, break_minutes?: number) => ({ start_time, end_time, break_minutes });

const dbWith = (...values: unknown[]) =>
  ({
    execute: jest.fn().mockResolvedValue([
      values.map((value) => ({ policy_key: 'required_break', policy_value: JSON.stringify(value) })),
      null,
    ]),
  }) as never;

describe('the hours of a shift with a break', () => {
  it('leave the break out, also overnight, and keep when the shift starts and ends', () => {
    expect(shiftMinutes(clock('09:00', '18:00', 60))).toBe(480);
    expect(shiftMinutes(clock('22:00', '06:30', 30))).toBe(480);
    expect(shiftHours(clock('09:00', '17:00', 45))).toBe(7.3);
    const day = { date: '2026-05-01' };
    expect(shiftBoundsMs({ ...day, ...clock('09:00', '18:00', 60) })).toEqual(
      shiftBoundsMs({ ...day, ...clock('09:00', '18:00') })
    );
  });
});

describe('assertBreaks', () => {
  const RULE = { hours: 6, minutes: 30 };

  it.each([
    ['a shift of exactly the hours', [clock('09:00', '15:00')]],
    ['a longer shift with the break', [clock('09:00', '15:30', 30), clock('22:00:00', '06:00:00', 45)]],
  ])('accepts %s', async (_case, shifts) => {
    await expect(assertBreaks(dbWith(RULE), shifts)).resolves.toBeUndefined();
  });

  it.each([
    ['none', [clock('09:00:00', '15:30:00')]],
    ['a shorter one', [clock('09:00', '15:00'), clock('09:00', '15:30', 29)]],
  ])('refuses a longer shift with %s, and says which', async (_case, shifts) => {
    await expect(assertBreaks(dbWith(RULE), shifts)).rejects.toThrow(
      'The shift 09:00-15:30 is longer than 6 hours and needs a break of at least 30 minutes'
    );
  });

  it('holds a shift to every active policy, and ignores a value no rule can use', async () => {
    const db = dbWith({ hours: 6 }, RULE, { hours: 9, minutes: 45 });
    await expect(assertBreaks(db, [clock('09:00', '18:00', 30)])).resolves.toBeUndefined();
    await expect(assertBreaks(db, [clock('09:00', '18:30', 30)])).rejects.toThrow('at least 45 minutes');
  });

  it('refuses a break as long as the shift, whatever the policies', async () => {
    await expect(assertBreaks(dbWith(), [clock('09:00', '10:00', 60)])).rejects.toThrow('must be shorter than the shift');
    await expect(assertBreaks(dbWith(), [clock('09:00', '18:00')])).resolves.toBeUndefined();
  });
});
