/**
 * What a request is about, in names, dates, hours and departments. The swap
 * lists, the approvals inbox and the notifications read it here, so whoever has
 * to answer is told the same thing in each place.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { DateUtils } from '../utils';
import type { PendingApprovalEntityRef } from '../types';

interface SwapShift {
  date: string;
  startTime: string;
  endTime: string;
  departmentName: string;
}

export interface SwapParties {
  requesterName: string;
  /** The shift the requester gives, also after the swap is approved. */
  requesterShift: SwapShift;
  targetName: string;
  targetShift: SwapShift;
}

/** Selects swap requests as `r`, with what `mapSwapParties` reads. */
export const SWAP_COLUMNS = `r.*,
  CONCAT(ru.first_name, ' ', ru.last_name) AS requester_name, CONCAT(tu.first_name, ' ', tu.last_name) AS target_name,
  rs.date AS requester_date, rs.start_time AS requester_start, rs.end_time AS requester_end, rd.name AS requester_department,
  ts.date AS target_date, ts.start_time AS target_start, ts.end_time AS target_end, td.name AS target_department`;

export const SWAP_FROM = `FROM shift_swap_requests r
  JOIN users ru ON ru.id = r.requester_user_id
  JOIN users tu ON tu.id = r.target_user_id
  JOIN shift_assignments ra ON ra.id = r.requester_assignment_id
  JOIN shifts rs ON rs.id = ra.shift_id
  JOIN departments rd ON rd.id = rs.department_id
  JOIN shift_assignments ta ON ta.id = r.target_assignment_id
  JOIN shifts ts ON ts.id = ta.shift_id
  JOIN departments td ON td.id = ts.department_id`;

const mapShift = (row: RowDataPacket, side: 'requester' | 'target' | 'shift'): SwapShift => ({
  date: DateUtils.toDateString(row[`${side}_date`]),
  startTime: row[`${side}_start`] as string,
  endTime: row[`${side}_end`] as string,
  departmentName: row[`${side}_department`] as string,
});

export const mapSwapParties = (row: RowDataPacket): SwapParties => ({
  requesterName: row.requester_name as string,
  requesterShift: mapShift(row, 'requester'),
  targetName: row.target_name as string,
  targetShift: mapShift(row, 'target'),
});

export const describeShift = (shift: SwapShift): string =>
  `${shift.date} ${shift.startTime.slice(0, 5)}-${shift.endTime.slice(0, 5)} ${shift.departmentName}`;

interface Absence {
  startDate: string;
  endDate: string;
  startTime?: string | null;
  endTime?: string | null;
}

/** "2026-12-24 to 2026-12-31", with the hours away when it takes a part of one day. */
export const describeAbsence = (a: Absence): string => {
  const at = (date: string, time?: string | null): string => (time ? `${date} ${time.slice(0, 5)}` : date);
  return `${at(a.startDate, a.startTime)} to ${at(a.endDate, a.endTime)}`;
};

const describePeriod = (row: RowDataPacket): string =>
  `from ${describeAbsence({
    startDate: DateUtils.toDateString(row.start_date),
    endDate: DateUtils.toDateString(row.end_date),
    startTime: row.start_time,
    endTime: row.end_time,
  })}`;

export const describeSwap = (swap: SwapParties): string =>
  `${swap.requesterName} gives ${describeShift(swap.requesterShift)} to ${swap.targetName} and takes ${describeShift(swap.targetShift)}`;

const fullName = (user: string): string => `CONCAT(${user}.first_name, ' ', ${user}.last_name)`;

/** For each kind of request, how it is read (as `r`) and said. */
const REQUESTS: Record<keyof PendingApprovalEntityRef, { select: string; describe: (row: RowDataPacket) => string }> = {
  shiftSwapRequestId: {
    select: `SELECT ${SWAP_COLUMNS} ${SWAP_FROM}`,
    describe: (row) => describeSwap(mapSwapParties(row)),
  },
  timeOffRequestId: {
    select: `SELECT r.id, r.type, r.start_date, r.end_date, r.start_time, r.end_time, ${fullName('u')} AS name
               FROM time_off_requests r JOIN users u ON u.id = r.user_id`,
    describe: (row) => `${row.name} asks for time off (${row.type}) ${describePeriod(row)}`,
  },
  employeeLoanId: {
    select: `SELECT r.id, r.start_date, r.end_date, ${fullName('u')} AS name, f.name AS from_unit, t.name AS to_unit
               FROM employee_loans r
               JOIN users u ON u.id = r.user_id
               JOIN org_units f ON f.id = r.from_org_unit_id
               JOIN org_units t ON t.id = r.to_org_unit_id`,
    describe: (row) => `${row.from_unit} lends ${row.name} to ${row.to_unit} ${describePeriod(row)}`,
  },
  // Old rows name no person, or a target that is not a shift.
  policyExceptionId: {
    select: `SELECT r.id, REPLACE(p.policy_key, '_', ' ') AS policy, ${fullName('ru')} AS requester, ${fullName('u')} AS person,
                    s.date AS shift_date, s.start_time AS shift_start, s.end_time AS shift_end, d.name AS shift_department
               FROM policy_exception_requests r
               JOIN policies p ON p.id = r.policy_id
               JOIN users ru ON ru.id = r.requested_by_user_id
               LEFT JOIN users u ON u.id = r.user_id
               LEFT JOIN shifts s ON s.id = r.target_id AND r.target_type IN ('shift_assignment', 'shift')
               LEFT JOIN departments d ON d.id = s.department_id`,
    describe: (row) =>
      `${row.requester} asks for an exception to the policy "${row.policy}"` +
      (row.person ? ` for ${row.person}` : '') +
      (row.shift_date ? ` on ${describeShift(mapShift(row, 'shift'))}` : ''),
  },
};

/** What each of these pending approvals is about, in the same order, for the people asked to decide them. */
export async function describeRequests(
  db: Pool | PoolConnection,
  refs: Array<Partial<Record<keyof PendingApprovalEntityRef, number | null>>>
): Promise<string[]> {
  const sentences: string[] = [];
  for (const kind of Object.keys(REQUESTS) as Array<keyof PendingApprovalEntityRef>) {
    const ids = refs.flatMap((ref) => ref[kind] ?? []);
    if (ids.length === 0) continue;
    const { select, describe } = REQUESTS[kind];
    const [rows] = await db.execute<RowDataPacket[]>(`${select} WHERE r.id IN (${ids.map(() => '?').join(', ')})`, ids);
    const byId = new Map(rows.map((row) => [row.id as number, describe(row)]));
    refs.forEach((ref, index) => {
      const id = ref[kind];
      if (id) sentences[index] = byId.get(id) as string;
    });
  }
  return sentences;
}

export const describeRequest = async (db: Pool | PoolConnection, ref: PendingApprovalEntityRef): Promise<string> =>
  (await describeRequests(db, [ref]))[0];

/** A decision's note, as the end of the notification that announces it. */
export const withNote = (body: string, note: string | null): string => (note ? `${body} Note: ${note}` : body);
