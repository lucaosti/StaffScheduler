/**
 * ShortShifts — the shifts of one schedule that still have fewer people than
 * their minimum: the first few, each with a link to its staffing, and the total.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import type { ScheduleShift } from '../../hooks/useSchedulePage';
import { formatTime } from '../../utils/format';

const SHOWN = 5;

interface Props {
  shifts: ScheduleShift[];
  /** Links each shift to its staffing; without it the shifts are only named. */
  canAssign: boolean;
}

const ShortShifts: React.FC<Props> = ({ shifts, canAssign }) => {
  const { t } = useTranslation();
  if (shifts.length === 0) return null;
  return (
    <div className="small mb-2">
      <strong className="text-danger">{t('schedule.shortShifts.title', { total: shifts.length })}</strong>
      <ul className="mb-0">
        {shifts.slice(0, SHOWN).map((shift) => {
          const summary = t('schedule.shortShifts.shift', {
            date: shift.date,
            start: formatTime(shift.startTime),
            end: formatTime(shift.endTime),
            assigned: shift.assignedStaff,
            min: shift.minStaff,
          });
          return (
            <li key={shift.id}>
              {canAssign ? <Link to={`/shifts?staff=${shift.id}`}>{summary}</Link> : summary}
            </li>
          );
        })}
      </ul>
      {shifts.length > SHOWN && (
        <span className="text-muted">{t('schedule.moreCount', { count: shifts.length - SHOWN })}</span>
      )}
    </div>
  );
};

export default ShortShifts;
