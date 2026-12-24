/**
 * Shared one-line summaries for an assignment and for the shift of a swap
 * candidate, an open offer or a swap request — used across ShiftSwaps.tsx and
 * its section components so the same
 * assignment reads identically wherever it appears.
 *
 * @author Luca Ostinelli
 */

import type { ShiftAssignment } from '../../types';
import { formatTime } from '../../utils/format';

// Module-private: only the describe* helpers below call it directly; nothing
// outside this file needs the bare time formatter.
const shiftTime = (value?: string): string => formatTime(value) || '—';

export const describe = (a: ShiftAssignment): string =>
  `${String(a.shiftDate ?? '').slice(0, 10)} ${shiftTime(a.startTime)}–${shiftTime(a.endTime)}`;

export const describeShift = (s: { date: string; startTime: string; endTime: string }): string =>
  `${s.date} ${shiftTime(s.startTime)}–${shiftTime(s.endTime)}`;
