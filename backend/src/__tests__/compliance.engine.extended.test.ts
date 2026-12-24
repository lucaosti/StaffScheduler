/**
 * Extended ComplianceEngine tests — covers:
 *   - Consecutive-day gap: a non-contiguous run correctly resets the streak counter.
 *   - Overlapping shifts are skipped, not double-flagged (MIN_REST_HOURS).
 *   - The shortest rest is the one reported.
 *   - `recordComplianceViolations`.
 */

import {
  CandidateShift,
  checkCompliance,
  ExistingAssignment,
  recordComplianceViolations,
} from '../services/ComplianceEngine';
import type { WorkingTimeLimits } from '../services/WorkingTimeLimitsService';

const policy: WorkingTimeLimits = {
  maxConsecutiveDays: 3,
  minRestHoursBetweenShifts: 8,
  maxHoursPerWeek: 40,
};

const shift = (date: string, start = '08:00', end = '16:00'): CandidateShift => ({
  date,
  startTime: start,
  endTime: end,
});

const existing = (id: number, date: string, start = '08:00', end = '16:00'): ExistingAssignment => ({
  id,
  date,
  startTime: start,
  endTime: end,
});

describe('checkCompliance — consecutive-day gap resets the run counter', () => {
  it('does not count non-adjacent days in the same streak', () => {
    const result = checkCompliance({
      candidate: shift('2026-05-07'),
      existing: [existing(1, '2026-05-04'), existing(2, '2026-05-06')],
      policy,
    });
    expect(result.ok).toBe(true);
  });

  it('correctly flags a fresh run that breaches the limit after a gap', () => {
    const boundary = checkCompliance({
      candidate: shift('2026-05-08'),
      existing: [existing(1, '2026-05-04'), existing(2, '2026-05-06'), existing(3, '2026-05-07')],
      policy,
    });
    expect(boundary.ok).toBe(true);

    const over = checkCompliance({
      candidate: shift('2026-05-09'),
      existing: [
        existing(1, '2026-05-04'),
        existing(2, '2026-05-06'),
        existing(3, '2026-05-07'),
        existing(4, '2026-05-08'),
      ],
      policy,
    });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.violations[0].code).toBe('MAX_CONSECUTIVE_DAYS');
      expect(over.violations[0].details.consecutiveDays).toBe(4);
    }
  });
});

describe('checkCompliance — overlapping shifts are not flagged by MIN_REST_HOURS', () => {
  it('does not emit MIN_REST_HOURS when the candidate overlaps with an existing shift', () => {
    const result = checkCompliance({
      candidate: shift('2026-05-04', '10:00', '18:00'),
      existing: [existing(1, '2026-05-04', '08:00', '16:00')],
      policy,
    });
    if (!result.ok) {
      const codes = result.violations.map((v) => v.code);
      expect(codes).not.toContain('MIN_REST_HOURS');
    } else {
      expect(result.ok).toBe(true);
    }
  });
});

describe('checkCompliance: several rests that are too short', () => {
  it('reports the shortest, whatever order the shifts come in', () => {
    const { violations } = checkCompliance({
      candidate: shift('2026-05-04', '08:00', '12:00'),
      existing: [existing(1, '2026-05-04', '17:00', '20:00'), existing(2, '2026-05-04', '01:00', '05:00')],
      policy,
    });
    expect(violations).toEqual([
      expect.objectContaining({ code: 'MIN_REST_HOURS', details: { restHours: 3, limit: 8, conflictingDate: '2026-05-04' } }),
    ]);
  });
});

describe('recordComplianceViolations', () => {
  it('writes one row per violation, all for the same person', async () => {
    const execute = jest.fn().mockResolvedValueOnce([{ affectedRows: 2 }, null]);
    const pool = { execute } as unknown as import('mysql2/promise').Pool;

    await recordComplianceViolations(pool, 42, [
      { code: 'MAX_WEEKLY_HOURS', message: 'too many', details: {} },
      { code: 'MIN_REST_HOURS', message: 'too soon', details: {} },
    ]);

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('INSERT INTO compliance_violations');
    expect(sql.match(/\(\?, \?, \?\)/g)).toHaveLength(2);
    expect(params).toEqual([42, 'MAX_WEEKLY_HOURS', 'too many', 42, 'MIN_REST_HOURS', 'too soon']);
  });

  it('does not fail when the insert does: the caller still has its refusal to report', async () => {
    const pool = { execute: jest.fn().mockRejectedValue(new Error('down')) } as unknown as import('mysql2/promise').Pool;
    await expect(
      recordComplianceViolations(pool, 42, [{ code: 'MIN_REST_HOURS', message: 'too soon', details: {} }])
    ).resolves.toBeUndefined();
  });
});
