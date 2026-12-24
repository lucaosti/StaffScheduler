/**
 * What a request is about, in names, dates, hours and departments. The swap
 * lists and the notifications read it here, so whoever has to answer is told
 * the same thing in both places.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { DateUtils } from '../utils';
import type { PendingApprovalEntityRef } from './ApprovalDecisionService';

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

const mapShift = (row: RowDataPacket, side: 'requester' | 'target'): SwapShift => ({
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

export const describeSwap = (swap: SwapParties): string =>
  `${swap.requesterName} gives ${describeShift(swap.requesterShift)} to ${swap.targetName} and takes ${describeShift(swap.targetShift)}`;

/** The request behind a pending approval, for the person asked to decide it. */
export async function describeRequest(db: Pool | PoolConnection, ref: PendingApprovalEntityRef): Promise<string> {
  if (ref.shiftSwapRequestId) {
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT ${SWAP_COLUMNS} ${SWAP_FROM} WHERE r.id = ?`, [
      ref.shiftSwapRequestId,
    ]);
    return describeSwap(mapSwapParties(rows[0]));
  }
  if (ref.timeOffRequestId) {
    const [[request]] = await db.execute<RowDataPacket[]>(
      `SELECT CONCAT(u.first_name, ' ', u.last_name) AS name, r.type, r.start_date, r.end_date, r.start_time, r.end_time
         FROM time_off_requests r JOIN users u ON u.id = r.user_id WHERE r.id = ?`,
      [ref.timeOffRequestId]
    );
    return `${request.name} asks for time off (${request.type}) from ${describeAbsence({
      startDate: DateUtils.toDateString(request.start_date),
      endDate: DateUtils.toDateString(request.end_date),
      startTime: request.start_time,
      endTime: request.end_time,
    })}`;
  }
  return ref.employeeLoanId ? `loan request #${ref.employeeLoanId}` : `policy exception request #${ref.policyExceptionId}`;
}

/** A decision's note, as the end of the notification that announces it. */
export const withNote = (body: string, note: string | null): string => (note ? `${body} Note: ${note}` : body);
