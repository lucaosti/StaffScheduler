/**
 * AttendanceService unit tests.
 *
 * Uses a queueable mysql2 Pool fake, same pattern as timeOff.service.test.ts.
 */

import { AttendanceService } from '../services/AttendanceService';
import { AuditLogService } from '../services/AuditLogService';
import { ConflictError } from '../errors';

type Tuple = [unknown, unknown];

const buildRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 5,
  shift_assignment_id: null,
  clock_in: '2026-07-10T08:00:00.000Z',
  clock_out: null,
  status: 'pending',
  reviewer_id: null,
  reviewed_at: null,
  review_notes: null,
  notes: null,
  created_at: '2026-07-10T08:00:00.000Z',
  updated_at: '2026-07-10T08:00:00.000Z',
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as never, execute };
};

describe('AttendanceService.clockIn', () => {
  it('refuses to clock in when an open record already exists', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 1 }], null] as Tuple); // open-record check

    const service = new AttendanceService(pool);
    await expect(service.clockIn(5)).rejects.toThrow(/open attendance record already exists/);
  });

  it('creates a pending record with no assignment link when the day is ambiguous', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check: none
      .mockResolvedValueOnce([[], null] as Tuple) // geofence check: no fences configured
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment: no unambiguous match
      .mockResolvedValueOnce([{ insertId: 10 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 10 })], null] as Tuple); // getById

    const service = new AttendanceService(pool);
    const created = await service.clockIn(5);

    expect(created.id).toBe(10);
    expect(created.status).toBe('pending');
    expect(execute.mock.calls[3][0]).toMatch(/INSERT INTO attendance_records/);
  });
});

describe('AttendanceService.clockIn — geofencing', () => {
  const geofenceRow = (polygon: unknown, id = 3) => ({ id, polygon: JSON.stringify(polygon) });
  const square = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }, { lat: 1, lng: 0 }];

  it('proceeds without a location when the caller has no active geofence', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check
      .mockResolvedValueOnce([[], null] as Tuple) // geofence check: none configured
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment
      .mockResolvedValueOnce([{ insertId: 10 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ id: 10 })], null] as Tuple);

    const created = await new AttendanceService(pool).clockIn(5, null, null);
    expect(created.id).toBe(10);
  });

  it('rejects a clock-in with no location when a geofence is configured', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check
      .mockResolvedValueOnce([[geofenceRow(square)], null] as Tuple) // geofence check: one active fence
      .mockResolvedValue([{ insertId: 1 }, null] as Tuple); // audit insert

    await expect(new AttendanceService(pool).clockIn(5, null, null)).rejects.toThrow(
      /outside the allowed area/
    );
    // Never reaches the INSERT.
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO attendance_records'))).toBe(false);
  });

  it('rejects a clock-in from a point outside every configured fence', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[geofenceRow(square)], null] as Tuple)
      .mockResolvedValue([{ insertId: 1 }, null] as Tuple);

    await expect(
      new AttendanceService(pool).clockIn(5, null, { lat: 50, lng: 50 })
    ).rejects.toThrow(/outside the allowed area/);
  });

  it('allows a clock-in from a point inside a configured fence', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check
      .mockResolvedValueOnce([[geofenceRow(square)], null] as Tuple) // geofence check
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment
      .mockResolvedValueOnce([{ insertId: 12 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ id: 12, geofence_id: 3 })], null] as Tuple);

    const created = await new AttendanceService(pool).clockIn(5, null, { lat: 0.5, lng: 0.5 });
    expect(created).toMatchObject({ id: 12, geofenceId: 3 });
    // The fence is stored, the coordinates are not (#1051).
    expect(execute.mock.calls[3][1]).toEqual([5, null, 3, null, 'self', null]);
  });

  it('is satisfied by any one of several configured fences (multi-department caller)', async () => {
    const other = [{ lat: 10, lng: 10 }, { lat: 10, lng: 11 }, { lat: 11, lng: 11 }, { lat: 11, lng: 10 }];
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[geofenceRow(square), geofenceRow(other, 4)], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 13 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ id: 13 })], null] as Tuple);

    const created = await new AttendanceService(pool).clockIn(5, null, { lat: 10.5, lng: 10.5 });
    expect(created.id).toBe(13);
    expect(execute.mock.calls[3][1]).toEqual([5, null, 4, null, 'self', null]);
  });

  it('audits a geofence rejection against the user, not against an attendance record (#978)', async () => {
    // No record exists for a rejected punch: an `attendance_record` entity
    // carrying a user id pointed the audit trail at an unrelated punch.
    const write = jest.spyOn(AuditLogService.prototype, 'write').mockResolvedValue();
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[geofenceRow(square)], null] as Tuple);

    await expect(new AttendanceService(pool).clockIn(5, null, null)).rejects.toThrow(/outside the allowed area/);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'attendance.clock_in_rejected_geofence', entityType: 'user', entityId: 5 })
    );
  });

  it('keeps the coordinates of a rejected punch out of the audit log (#1051)', async () => {
    const write = jest.spyOn(AuditLogService.prototype, 'write').mockResolvedValue();
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[geofenceRow(square)], null] as Tuple);

    await expect(new AttendanceService(pool).clockIn(5, null, { lat: 50, lng: 51 })).rejects.toThrow(
      /outside the allowed area/
    );
    expect(write.mock.calls[0][0]).toEqual({
      actorId: 5,
      action: 'attendance.clock_in_rejected_geofence',
      entityType: 'user',
      entityId: 5,
      description: "Clock-in rejected: outside every geofence configured for this user's departments",
    });
  });

  it('skips the geofence for a kiosk punch and records the device (#978)', async () => {
    // A kiosk is bound to one department and physically placed there, and it
    // sends no coordinates: checking the fence rejected every kiosk clock-in
    // in a fenced department.
    const write = jest.spyOn(AuditLogService.prototype, 'write').mockResolvedValue();
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment
      .mockResolvedValueOnce([{ insertId: 14 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 14, source: 'kiosk', kiosk_device_id: 9 })], null] as Tuple);

    const created = await new AttendanceService(pool).clockIn(5, null, null, 9);

    expect(execute.mock.calls.some(([sql]) => String(sql).includes('department_geofences'))).toBe(false);
    expect(execute.mock.calls[2][1]).toEqual([5, null, null, null, 'kiosk', 9]);
    expect(created).toMatchObject({ id: 14, source: 'kiosk', kioskDeviceId: 9 });
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'attendance.clock_in', after: expect.objectContaining({ source: 'kiosk', kioskDeviceId: 9 }) })
    );
  });
});

describe('AttendanceService.clockIn — one open record per user (#851)', () => {
  const insertFailing = (error: unknown) => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check: none (the race window)
      .mockResolvedValueOnce([[], null] as Tuple) // geofence check
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment
      .mockRejectedValueOnce(error); // INSERT
    return new AttendanceService(pool);
  };

  it('maps the unique-key violation of a concurrent clock-in to a 409 ConflictError', async () => {
    // Two requests can both pass the open-record check; the UNIQUE
    // (user_id, open_marker) key rejects the second INSERT. Mapped by the
    // driver's error code, never by message text.
    const duplicate = Object.assign(new Error("Duplicate entry '5-1' for key 'uq_attendance_one_open'"), {
      code: 'ER_DUP_ENTRY',
    });
    await expect(insertFailing(duplicate).clockIn(5)).rejects.toBeInstanceOf(ConflictError);
  });

  it('rethrows any other INSERT failure unchanged', async () => {
    const fault = Object.assign(new Error('connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
    await expect(insertFailing(fault).clockIn(5)).rejects.toBe(fault);
  });
});

describe('AttendanceService.punch', () => {
  it('clocks in when the user has no open record', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // punch's own lookup: never punched
      .mockResolvedValueOnce([[], null] as Tuple) // clockIn's open-record check
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment (no geofence query for a kiosk)
      .mockResolvedValueOnce([{ insertId: 10 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 10 })], null] as Tuple); // getById

    const result = await new AttendanceService(pool).punch(5, 9);

    expect(result.action).toBe('clocked_in');
    expect(result.record.id).toBe(10);
    expect(execute.mock.calls[3][1]).toEqual([5, null, null, null, 'kiosk', 9]);
  });

  it('clocks out the open record when one already exists', async () => {
    const write = jest.spyOn(AuditLogService.prototype, 'write').mockResolvedValue();
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow({ id: 7, seconds_ago: 3600 })], null] as Tuple) // punch's own lookup: one open
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // clockOut's UPDATE
      .mockResolvedValueOnce([[buildRow({ id: 7, clock_out: '2026-07-10T16:00:00.000Z' })], null] as Tuple); // getById

    const result = await new AttendanceService(pool).punch(5, 9);

    expect(result.action).toBe('clocked_out');
    expect(result.record.id).toBe(7);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'attendance.clock_out', after: expect.objectContaining({ source: 'kiosk', kioskDeviceId: 9 }) })
    );
  });

  it('treats a second punch seconds after a clock-in as a double tap, not a clock-out (#851)', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildRow({ id: 7, seconds_ago: 2 })], null] as Tuple);

    const result = await new AttendanceService(pool).punch(5, 9);

    expect(result).toMatchObject({ action: 'clocked_in', record: { id: 7 } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('treats a second punch seconds after a clock-out as a double tap, not a new clock-in (#851)', async () => {
    const { pool, execute } = makePool();
    const closed = buildRow({ id: 7, clock_out: '2026-07-10T16:00:00.000Z', seconds_ago: 2 });
    execute.mockResolvedValueOnce([[closed], null] as Tuple);

    const result = await new AttendanceService(pool).punch(5, 9);

    expect(result).toMatchObject({ action: 'clocked_out', record: { id: 7 } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('clocks in again once the last clock-out is older than the double-tap window', async () => {
    const { pool, execute } = makePool();
    const closed = buildRow({ id: 7, clock_out: '2026-07-10T16:00:00.000Z', seconds_ago: 10 });
    execute
      .mockResolvedValueOnce([[closed], null] as Tuple) // punch's own lookup
      .mockResolvedValueOnce([[], null] as Tuple) // clockIn's open-record check
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment
      .mockResolvedValueOnce([{ insertId: 8 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 8 })], null] as Tuple); // getById

    const result = await new AttendanceService(pool).punch(5, 9);

    expect(result).toMatchObject({ action: 'clocked_in', record: { id: 8 } });
  });
});

describe('AttendanceService.clockOut', () => {
  it('refuses when the record belongs to another user', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple) // UPDATE matched 0
      .mockResolvedValueOnce([[buildRow({ user_id: 999 })], null] as Tuple); // getById

    const service = new AttendanceService(pool);
    await expect(service.clockOut(5, 1)).rejects.toThrow(/Forbidden/);
  });

  it('refuses to clock out an already-closed record', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ user_id: 5, clock_out: '2026-07-10T16:00:00.000Z' })], null] as Tuple);

    const service = new AttendanceService(pool);
    await expect(service.clockOut(5, 1)).rejects.toThrow(/already clocked out/);
  });

  it('clocks out successfully', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[buildRow({ clock_out: '2026-07-10T16:00:00.000Z' })], null] as Tuple); // getById

    const service = new AttendanceService(pool);
    const result = await service.clockOut(5, 1);
    expect(result.clockOut).toBe('2026-07-10T16:00:00.000Z');
  });
});

describe('AttendanceService.approve', () => {
  it('refuses to approve a record that is still clocked in', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ clock_out: null })], null] as Tuple);

    const service = new AttendanceService(pool);
    await expect(service.approve(1, 99)).rejects.toThrow(/still clocked in/);
  });

  it('refuses to approve a record that is not pending', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ clock_out: '2026-07-10T16:00:00.000Z', status: 'rejected' })], null] as Tuple);

    const service = new AttendanceService(pool);
    await expect(service.approve(1, 99)).rejects.toThrow(/Cannot approve record in status 'rejected'/);
  });

  it('approves a completed pending record', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[buildRow({ clock_out: '2026-07-10T16:00:00.000Z', status: 'approved', reviewer_id: 99 })], null] as Tuple);

    const service = new AttendanceService(pool);
    const result = await service.approve(1, 99, 'looks fine');
    expect(result.status).toBe('approved');
    expect(result.reviewerId).toBe(99);
  });
});

describe('AttendanceService.reject', () => {
  it('rejects only when status is pending', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ status: 'approved' })], null] as Tuple);

    const service = new AttendanceService(pool);
    await expect(service.reject(1, 99)).rejects.toThrow(/Cannot reject record in status 'approved'/);
  });
});

describe('AttendanceService.getCostEstimate', () => {
  it('combines planned and actual cost from separate aggregate queries', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ hours: '40.00', cost: '1000.00' }], null] as Tuple) // planned
      .mockResolvedValueOnce([[{ hours: '8.00', cost: '224.00' }], null] as Tuple); // actual

    const service = new AttendanceService(pool);
    const estimate = await service.getCostEstimate({ startDate: '2026-07-01', endDate: '2026-07-31' });

    expect(estimate.plannedHours).toBe(40);
    expect(estimate.plannedCost).toBe(1000);
    expect(estimate.actualHours).toBe(8);
    expect(estimate.actualCost).toBe(224);
  });
});

// ── Error ladders and list/estimate variants (coverage of every branch) ──────
// The affectedRows===0 ladders re-read the row to produce a precise typed
// error; each arm below pins one diagnosis so a refactor can't silently
// swap a 404 for a 409.

describe('AttendanceService.clockIn — failure diagnosis', () => {
  it('throws an internal error when the created row cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check
      .mockResolvedValueOnce([[], null] as Tuple) // geofence check: no fences configured
      .mockResolvedValueOnce([[], null] as Tuple) // findAssignment
      .mockResolvedValueOnce([{ insertId: 10 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[], null] as Tuple); // getById: gone

    await expect(new AttendanceService(pool).clockIn(5)).rejects.toThrow(
      'Failed to retrieve created attendance record'
    );
  });

  it('links the punch to an unambiguous shift assignment for today', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // open-record check
      .mockResolvedValueOnce([[], null] as Tuple) // geofence check: no fences configured
      .mockResolvedValueOnce([[{ id: 77 }], null] as Tuple) // one assignment today
      .mockResolvedValueOnce([{ insertId: 11 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ id: 11, shift_assignment_id: 77 })], null] as Tuple)
      .mockResolvedValue([{ insertId: 1 }, null] as Tuple); // audit insert

    const created = await new AttendanceService(pool).clockIn(5, 'note');

    expect(created.shiftAssignmentId).toBe(77);
    expect(execute.mock.calls[3][1]).toEqual([5, 77, null, 'note', 'self', null]);
  });
});

describe('AttendanceService.clockOut — failure diagnosis', () => {
  it('throws 404 when the record does not exist at all', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple) // UPDATE misses
      .mockResolvedValueOnce([[], null] as Tuple); // getById: nothing

    await expect(new AttendanceService(pool).clockOut(5, 99)).rejects.toThrow(
      'Attendance record not found'
    );
  });

  it('throws an internal error when the closed row cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE hits
      .mockResolvedValueOnce([[], null] as Tuple); // getById: gone

    await expect(new AttendanceService(pool).clockOut(5, 1)).rejects.toThrow(
      'Failed to retrieve clocked-out record'
    );
  });
});

describe('AttendanceService.list', () => {
  const run = async (filters: Parameters<AttendanceService['list']>[0]) => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildRow()], null] as Tuple);
    await new AttendanceService(pool).list(filters);
    return execute.mock.calls[0];
  };

  it('builds an unfiltered query', async () => {
    const [sql, params] = await run({});
    expect(sql).not.toContain('WHERE');
    expect(params).toEqual([]);
  });

  it('filters by user', async () => {
    const [sql, params] = await run({ userId: 5 });
    expect(sql).toContain('user_id = ?');
    expect(params).toEqual([5]);
  });

  it('filters by status', async () => {
    const [sql, params] = await run({ status: 'approved' as never });
    expect(sql).toContain('status = ?');
    expect(params).toEqual(['approved']);
  });

  it.each([
    [{ rangeStart: '2026-07-01' }, 'WHERE DATE(clock_in) >= ? ORDER', ['2026-07-01']],
    [{ rangeEnd: '2026-07-31' }, 'WHERE DATE(clock_in) <= ? ORDER', ['2026-07-31']],
    [{ open: true }, 'WHERE clock_out IS NULL ORDER', []],
    [{ open: false }, 'WHERE clock_out IS NOT NULL ORDER', []],
  ])('filters by %j', async (filters, where, expected) => {
    const [sql, params] = await run(filters);
    expect(sql).toContain(where);
    expect(params).toEqual(expected);
  });

  it('combines all filters with AND', async () => {
    const [sql, params] = await run({
      userId: 5,
      status: 'pending' as never,
      rangeStart: '2026-07-01',
      rangeEnd: '2026-07-31',
    });
    expect(sql).toContain('user_id = ? AND status = ? AND DATE(clock_in) >= ? AND DATE(clock_in) <= ?');
    expect(params).toEqual([5, 'pending', '2026-07-01', '2026-07-31']);
  });
});

describe('AttendanceService.approve — failure diagnosis', () => {
  it('throws 404 when the record does not exist', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);

    await expect(new AttendanceService(pool).approve(99, 2)).rejects.toThrow(
      'Attendance record not found'
    );
  });

  it('refuses self-approval even for a reviewer with the permission', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ user_id: 2, clock_out: '2026-07-10T16:00:00.000Z' })], null] as Tuple);

    await expect(new AttendanceService(pool).approve(1, 2)).rejects.toThrow(
      /cannot approve your own/
    );
  });

  it('throws an internal error when the approved row cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);

    await expect(new AttendanceService(pool).approve(1, 2)).rejects.toThrow(
      'Failed to retrieve approved record'
    );
  });
});

describe('AttendanceService.reject — failure diagnosis and success', () => {
  it('throws 404 when the record does not exist', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);

    await expect(new AttendanceService(pool).reject(99, 2)).rejects.toThrow(
      'Attendance record not found'
    );
  });

  it('refuses self-rejection', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ user_id: 2 })], null] as Tuple);

    await expect(new AttendanceService(pool).reject(1, 2)).rejects.toThrow(
      /cannot reject your own/
    );
  });

  it('rejects a pending record and audits the decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ status: 'rejected', reviewer_id: 2 })], null] as Tuple)
      .mockResolvedValue([{ insertId: 1 }, null] as Tuple); // audit insert

    const rejected = await new AttendanceService(pool).reject(1, 2, 'late punch');

    expect(rejected.status).toBe('rejected');
    expect(execute.mock.calls[0][1]).toEqual([2, 'late punch', 1, 2]);
  });

  it('throws an internal error when the rejected row cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);

    await expect(new AttendanceService(pool).reject(1, 2)).rejects.toThrow(
      'Failed to retrieve rejected record'
    );
  });
});

describe('AttendanceService.getCostEstimate — department scoping', () => {
  it('omits the department condition when no departmentId is given', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ hours: 10, cost: 100 }], null] as Tuple)
      .mockResolvedValueOnce([[{ hours: 8, cost: 80 }], null] as Tuple);

    const estimate = await new AttendanceService(pool).getCostEstimate({
      startDate: '2026-07-01',
      endDate: '2026-07-31',
    });

    expect(execute.mock.calls[0][0]).not.toContain('department_id = ?');
    expect(execute.mock.calls[0][1]).toEqual(['2026-07-01', '2026-07-31']);
    expect(estimate.plannedHours).toBe(10);
    expect(estimate.actualCost).toBe(80);
  });

  it('scopes both aggregates when departmentId is given', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ hours: 10, cost: 100 }], null] as Tuple)
      .mockResolvedValueOnce([[{ hours: 8, cost: 80 }], null] as Tuple);

    await new AttendanceService(pool).getCostEstimate({
      startDate: '2026-07-01',
      endDate: '2026-07-31',
      departmentId: 4,
    });

    expect(execute.mock.calls[0][0]).toContain('department_id = ?');
    expect(execute.mock.calls[0][1]).toEqual(['2026-07-01', '2026-07-31', 4]);
    expect(execute.mock.calls[1][1]).toEqual(['2026-07-01', '2026-07-31', 4]);
  });
});

describe('AttendanceService — residual default/fallback branches', () => {
  it('list() with no argument behaves like an empty filter', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);

    const result = await new AttendanceService(pool).list();

    expect(result).toEqual([]);
    expect(execute.mock.calls[0][0]).not.toContain('WHERE');
  });

  it('approve() and reject() default notes to null in the audit trail', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ status: 'approved' })], null] as Tuple)
      .mockResolvedValue([{ insertId: 1 }, null] as Tuple);
    await new AttendanceService(pool).approve(1, 2);

    const { pool: pool2, execute: execute2 } = makePool();
    execute2
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[buildRow({ status: 'rejected' })], null] as Tuple)
      .mockResolvedValue([{ insertId: 1 }, null] as Tuple);
    await new AttendanceService(pool2).reject(1, 2);

    // Both UPDATE statements received null for the notes placeholder.
    expect(execute.mock.calls[0][1][1]).toBeNull();
    expect(execute2.mock.calls[0][1][1]).toBeNull();
  });

  it('getCostEstimate() degrades to zeros when the driver returns null aggregates', async () => {
    // A no-GROUP-BY SUM always yields exactly one row, but the driver can
    // surface NULL (e.g. decimal handling differences); Number(null) is 0 and
    // the || 0 keeps NaN from a malformed value out of the API.
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ hours: null, cost: null }], null] as Tuple)
      .mockResolvedValueOnce([[{ hours: 'not-a-number', cost: undefined }], null] as Tuple);

    const estimate = await new AttendanceService(pool).getCostEstimate({
      startDate: '2026-07-01',
      endDate: '2026-07-31',
    });

    expect(estimate.plannedHours).toBe(0);
    expect(estimate.plannedCost).toBe(0);
    expect(estimate.actualHours).toBe(0);
    expect(estimate.actualCost).toBe(0);
  });
});

describe('AttendanceService.detectAnomalies', () => {
  const anomalyRow = (overrides: Record<string, unknown> = {}) => ({
    id: 1,
    user_id: 5,
    full_name: 'Ada Lovelace',
    clock_in: '2026-07-10 09:00:00',
    clock_out: '2026-07-10 17:00:00',
    shift_assignment_id: 10,
    late_minutes: 0,
    early_minutes: null,
    overdue_minutes: null,
    ...overrides,
  });

  it('flags a punch with no matching assignment, and nothing else', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // thresholds: none configured
      .mockResolvedValueOnce([
        [anomalyRow({ shift_assignment_id: null, late_minutes: null })],
        null,
      ] as Tuple);

    const anomalies = await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31');

    expect(anomalies).toEqual([
      { attendanceRecordId: 1, userId: 5, fullName: 'Ada Lovelace', type: 'unmatched_punch', minutes: null, clockIn: '2026-07-10 09:00:00', clockOut: '2026-07-10 17:00:00' },
    ]);
  });

  it('flags a late clock-in past the default grace', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[anomalyRow({ late_minutes: 25 })], null] as Tuple);

    const anomalies = await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31');

    expect(anomalies).toEqual([
      { attendanceRecordId: 1, userId: 5, fullName: 'Ada Lovelace', type: 'late_clock_in', minutes: 25, clockIn: '2026-07-10 09:00:00', clockOut: '2026-07-10 17:00:00' },
    ]);
  });

  it('does not flag a clock-in within the grace threshold', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[anomalyRow({ late_minutes: 5 })], null] as Tuple);

    expect(await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31')).toEqual([]);
  });

  it('flags an early clock-out past the grace', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[anomalyRow({ early_minutes: 45 })], null] as Tuple);

    const anomalies = await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31');

    expect(anomalies).toEqual([
      { attendanceRecordId: 1, userId: 5, fullName: 'Ada Lovelace', type: 'early_clock_out', minutes: 45, clockIn: '2026-07-10 09:00:00', clockOut: '2026-07-10 17:00:00' },
    ]);
  });

  it('flags a clock-out still open well past the shift end', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([
        [anomalyRow({ clock_out: null, early_minutes: null, overdue_minutes: 90 })],
        null,
      ] as Tuple);

    const anomalies = await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31');

    expect(anomalies).toEqual([
      { attendanceRecordId: 1, userId: 5, fullName: 'Ada Lovelace', type: 'missing_clock_out', minutes: null, clockIn: '2026-07-10 09:00:00', clockOut: null },
    ]);
  });

  it('does not flag an open punch still within its shift window', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([
        [anomalyRow({ clock_out: null, early_minutes: null, overdue_minutes: -60 })],
        null,
      ] as Tuple);

    expect(await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31')).toEqual([]);
  });

  it('flags both a late arrival and an early departure on the same punch', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[anomalyRow({ late_minutes: 30, early_minutes: 30 })], null] as Tuple);

    const anomalies = await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31');

    expect(anomalies.map((a) => a.type).sort()).toEqual(['early_clock_out', 'late_clock_in']);
  });

  it('applies organization-configured thresholds instead of the defaults', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          { key: 'late_clock_in_grace_minutes', value: '30' },
          { key: 'early_clock_out_grace_minutes', value: '30' },
        ],
        null,
      ] as Tuple)
      // 20 minutes late would fail the default 10-minute grace, but not a
      // configured 30-minute one.
      .mockResolvedValueOnce([[anomalyRow({ late_minutes: 20 })], null] as Tuple);

    expect(await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31')).toEqual([]);
  });

  it('reports nothing for a fully unremarkable punch', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[anomalyRow()], null] as Tuple);

    expect(await new AttendanceService(pool).detectAnomalies('2026-07-01', '2026-07-31')).toEqual([]);
  });
});

describe('AttendanceService.correct', () => {
  let closedPeriods: unknown[];
  /** The person's shifts on the day of the corrected clock-in. */
  let assignments: Array<{ id: number }>;
  beforeEach(() => {
    closedPeriods = [];
    assignments = [];
  });

  const clockIn = new Date('2026-07-10T08:00:00Z');
  const clockOut = new Date('2026-07-10T16:00:00Z');
  const correction = { clockIn, clockOut, reason: 'Forgot to clock out' };

  /** A pool holding the person's records, whose transactions run on `conn`. */
  const poolWith = (...rows: Array<Record<string, unknown>>) => {
    const { pool, execute } = makePool();
    execute.mockImplementation(async (sql: string) => [
      sql.includes('FROM shift_assignments') ? assignments : rows.slice(0, 1), // else getById
      null,
    ]);
    const conn = {
      execute: jest.fn(async (sql: string, _params?: unknown[]) => [sql.includes('attendance_periods') ? closedPeriods : rows, null]),
      beginTransaction: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      release: jest.fn(),
    };
    Object.assign(pool, { getConnection: jest.fn().mockResolvedValue(conn) });
    return { service: new AttendanceService(pool), conn };
  };

  it('sets the times, makes the record pending and audits old and new times in one transaction', async () => {
    const { service, conn } = poolWith(buildRow({ status: 'approved', clock_out: '2026-07-10T20:00:00.000Z' }));

    await service.correct(1, 99, correction);

    const [, , , update, audit] = conn.execute.mock.calls;
    expect(update[0]).toMatch(/status = 'pending'/);
    expect(update[1]).toEqual([clockIn, clockOut, null, 1]);
    expect(audit[1]).toEqual(expect.arrayContaining([
      99,
      'attendance.correct',
      'Forgot to clock out',
      JSON.stringify({
        clockIn: '2026-07-10T08:00:00.000Z',
        clockOut: '2026-07-10T20:00:00.000Z',
        shiftAssignmentId: null,
        status: 'approved',
      }),
    ]));
    expect(conn.commit).toHaveBeenCalled();
  });

  it.each([
    ['keeps its shift among two of that day', [{ id: 10 }, { id: 11 }], 11],
    ['takes the only shift of the new day', [{ id: 20 }], 20],
    ['has no shift when the new day has none', [], null],
    ['has no shift when the new day has two others', [{ id: 20 }, { id: 21 }], null],
  ])('a corrected record %s', async (_name, onThatDay, expected) => {
    assignments = onThatDay;
    const { service, conn } = poolWith(buildRow({ shift_assignment_id: 11 }));
    await service.correct(1, 99, correction);
    const update = conn.execute.mock.calls.find(([sql]) => sql.includes('UPDATE attendance_records'))!;
    expect(update[1]).toEqual([clockIn, clockOut, expected, 1]);
  });

  it('rolls the correction back when its audit entry cannot be written', async () => {
    const { service, conn } = poolWith(buildRow());
    conn.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO audit_logs')) throw new Error('audit down');
      return [sql.includes('attendance_periods') ? [] : [buildRow()], null];
    });

    await expect(service.correct(1, 99, correction)).rejects.toThrow('audit down');
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  it.each([
    ['a closed record', { clock_in: '2026-07-10T15:00:00Z', clock_out: '2026-07-10T18:00:00Z' }],
    ['an open record', { clock_in: '2026-07-10T15:00:00Z', clock_out: null }],
  ])('refuses times that overlap %s of the same person', async (_name, other) => {
    const { service } = poolWith(buildRow(), buildRow({ id: 2, ...other }));
    await expect(service.correct(1, 99, correction)).rejects.toThrow(ConflictError);
  });

  it('refuses to touch a day of a closed period', async () => {
    closedPeriods = [{ id: 1 }];
    const { service, conn } = poolWith(buildRow());
    await expect(service.correct(1, 99, correction)).rejects.toThrow(/closed attendance period/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('accepts times next to another record or over a rejected one', async () => {
    const { service, conn } = poolWith(
      buildRow(),
      buildRow({ id: 2, clock_in: '2026-07-10T16:00:00Z', clock_out: '2026-07-10T18:00:00Z' }),
      buildRow({ id: 3, clock_in: '2026-07-10T09:00:00Z', clock_out: '2026-07-10T10:00:00Z', status: 'rejected' })
    );
    await service.correct(1, 99, correction);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('refuses a clock-out in the future', async () => {
    const { service } = poolWith(buildRow());
    const future = new Date(Date.now() + 60_000);
    await expect(service.correct(1, 99, { ...correction, clockOut: future })).rejects.toThrow(/in the future/);
  });

  it('refuses the reviewer their own record', async () => {
    const { service } = poolWith(buildRow({ user_id: 99 }));
    await expect(service.correct(1, 99, correction)).rejects.toThrow(/your own/);
    await expect(service.add(99, 99, correction)).rejects.toThrow(/your own/);
  });

  describe('AttendanceService.add', () => {
    it('writes the record with the only shift of its day and audits it', async () => {
      assignments = [{ id: 20 }];
      const { service, conn } = poolWith(buildRow({ status: 'rejected' }));
      await service.add(7, 99, correction);

      const [insert, audit] = conn.execute.mock.calls.slice(-2);
      expect(insert[0]).toContain('INSERT INTO attendance_records');
      expect(insert[1]).toEqual([7, 20, clockIn, clockOut]);
      expect(audit[1]).toEqual(expect.arrayContaining([99, 'attendance.add', 'Forgot to clock out']));
      expect(conn.commit).toHaveBeenCalled();
    });

    it.each([
      ['in the future', { clockOut: new Date(Date.now() + 60_000) }, /in the future/],
      ['over another record', {}, /overlap another attendance record/],
    ])('refuses times %s', async (_name, change, message) => {
      const { service, conn } = poolWith(buildRow({ clock_in: clockIn, clock_out: clockOut }));
      await expect(service.add(7, 99, { ...correction, ...change })).rejects.toThrow(message);
      expect(conn.rollback).toHaveBeenCalled();
    });

    it('throws 404 when the person does not exist', async () => {
      const { service } = poolWith();
      await expect(service.add(7, 99, correction)).rejects.toThrow('User not found');
    });
  });

  it('throws 404 when the record does not exist', async () => {
    const { service } = poolWith();
    await expect(service.correct(1, 99, correction)).rejects.toThrow(/not found/);
  });
});
