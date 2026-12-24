/**
 * WeekView — the week grid of the Schedule page: a day-by-day agenda list on
 * narrow viewports, a shift × day table on wide ones. Both render the same
 * underlying shifts and people, just laid out differently — see Schedule.tsx.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ScheduleShift } from '../../hooks/useSchedulePage';
import { formatTime, toLocalDateString } from '../../utils/format';

interface Props {
  isNarrow: boolean;
  weekDates: Date[];
  /** Sorted by `day`, the calendar day a shift is shown under. */
  weekShifts: { shift: ScheduleShift; day: string }[];
  formatDate: (date: Date) => string;
  /** The names of the day's public holidays, or an empty text. */
  holidayOn: (date: Date) => string;
  /** Opens the staffing of a shift; absent for a caller who may not assign. */
  onAssign?: (shift: ScheduleShift) => void;
}

const WeekView: React.FC<Props> = ({
  isNarrow,
  weekDates,
  weekShifts,
  formatDate,
  holidayOn,
  onAssign,
}) => {
  const { t } = useTranslation();

  if (isNarrow) {
    return (
      <div className="d-flex flex-column gap-3">
        {weekShifts.length === 0 ? (
          <div className="card">
            <div className="card-body text-center text-muted py-4">
              {t('schedule.noShiftsToDisplay')}
            </div>
          </div>
        ) : (
          weekDates.map((date) => (
            <div className="card" key={date.toISOString()}>
              <div className="card-header fw-semibold">
                {formatDate(date)}
                <div className="small text-danger">{holidayOn(date)}</div>
              </div>
              <ul className="list-group list-group-flush">
                {weekShifts.filter(({ day }) => day === toLocalDateString(date)).map(({ shift }) => {
                  const isCancelled = shift.status === 'cancelled';
                  const shortBy = shift.minStaff - shift.assignments.length;
                  return (
                    <li className="list-group-item" key={shift.id}>
                      <div className="d-flex justify-content-between align-items-start gap-2">
                        <small className="text-muted">{`${formatTime(shift.startTime)} - ${formatTime(shift.endTime)}`}</small>
                        {shift.departmentName && <span className="badge bg-primary">{shift.departmentName}</span>}
                      </div>
                      {isCancelled ? (
                        <span className="badge bg-secondary">{t('shifts.table.cancelled')}</span>
                      ) : shift.assignments.length > 0 ? (
                        <div className="d-flex flex-wrap gap-1 mt-2">
                          {shift.assignments.map((assignment) => (
                            <span key={assignment.id} className="badge bg-success">
                              {assignment.userName}
                            </span>
                          ))}
                        </div>
                      ) : onAssign && (
                        <button type="button" className="btn btn-link btn-sm p-0 mt-2" onClick={() => onAssign(shift)}>
                          <i className="bi bi-plus-circle" aria-hidden="true"></i>{' '}
                          {t('schedule.assignStaff')}
                        </button>
                      )}
                      {!isCancelled && shortBy > 0 && (
                        <div className="small text-danger mt-1">
                          {t('schedule.needMore', { count: shortBy })}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-body p-0">
        <div className="table-responsive">
          <table className="table table-bordered mb-0">
            <thead>
              <tr>
                <th scope="col" style={{ width: '200px' }}>{t('schedule.shiftColumnHeader')}</th>
                {weekDates.map((date) => (
                  <th scope="col" key={date.toISOString()} className="text-center">
                    {formatDate(date)}
                    <div className="small text-danger">{holidayOn(date)}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {weekShifts.length === 0 ? (
                <tr>
                  <td colSpan={weekDates.length + 1} className="text-center text-muted py-4">
                    {t('schedule.noShiftsToDisplay')}
                  </td>
                </tr>
              ) : (
                weekShifts.map(({ shift, day }) => (
                  <tr key={shift.id}>
                    <td className="align-middle">
                      <div>
                        <strong>{shift.date}</strong>
                        <br />
                        <small className="text-muted">{`${formatTime(shift.startTime)} - ${formatTime(shift.endTime)}`}</small>
                        <br />
                        {shift.departmentName && <span className="badge bg-primary">{shift.departmentName}</span>}
                      </div>
                    </td>
                    {weekDates.map((date) => (
                      <td key={date.toISOString()} className="align-middle text-center">
                        {toLocalDateString(date) !== day ? null : shift.status === 'cancelled' ? (
                          <span className="badge bg-secondary">{t('shifts.table.cancelled')}</span>
                        ) : shift.assignments.length > 0 ? (
                          <div className="d-flex flex-column gap-1">
                            {shift.assignments.map((assignment) => (
                              <div
                                key={assignment.id}
                                className="badge bg-success text-wrap"
                                style={{ fontSize: '0.75em' }}
                              >
                                {assignment.userName}
                              </div>
                            ))}
                            {shift.assignments.length < shift.minStaff && (
                              <small className="text-danger">
                                {t('schedule.needMore', { count: shift.minStaff - shift.assignments.length })}
                              </small>
                            )}
                          </div>
                        ) : onAssign && (
                          <button type="button" className="btn btn-link btn-sm" onClick={() => onAssign(shift)}>
                            <i className="bi bi-plus-circle" aria-hidden="true"></i>
                            <br />
                            {t('schedule.assignStaff')}
                          </button>
                        )}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default WeekView;
