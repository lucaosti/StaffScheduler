/**
 * ShiftTable — Grid/card list of shifts with edit, staffing and delete actions.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Shift } from '../../types';
import EmptyState from '../../components/EmptyState';
import Dropdown from '../../components/Dropdown';
import { formatShiftDuration, formatTime, toLocalDateString } from '../../utils/format';

interface Props {
  shifts: Shift[];
  departmentNameById: Map<number, string>;
  searchTerm: string;
  /** Their shifts can only be looked at. */
  archivedScheduleIds: Set<number>;
  onEdit: (shift: Shift) => void;
  /**
   * Optional so the table stays usable by a caller who cannot staff a shift.
   * The menu entry is omitted rather than disabled: a control that only ever
   * refuses teaches the reader the app is broken, not that they lack the
   * permission.
   */
  onManageStaff?: (shift: Shift) => void;
  onCancel: (shift: Shift) => void;
  onDelete: (shiftId: string | number) => void;
  onAddNew: () => void;
  hasSchedules: boolean;
}

// The API sends `HH:MM:SS`; both helpers normalise it (#891).
const formatShiftTime = (shift: Shift) => `${formatTime(shift.startTime)} - ${formatTime(shift.endTime)}`;

const ShiftTable: React.FC<Props> = ({
  shifts,
  departmentNameById,
  searchTerm,
  archivedScheduleIds,
  onEdit,
  onManageStaff,
  onCancel,
  onDelete,
  onAddNew,
  hasSchedules,
}) => {
  const { t } = useTranslation();

  if (shifts.length === 0) {
    return (
      <EmptyState
        icon="bi-clock"
        title={t('shifts.table.emptyTitle')}
        message={
          searchTerm
            ? t('shifts.table.emptySearchMessage')
            : !hasSchedules
              ? t('shifts.table.emptyNoSchedulesMessage')
              : t('shifts.table.emptyStartMessage')
        }
        action={
          !searchTerm && hasSchedules
            ? { label: t('shifts.table.createFirstShift'), onClick: onAddNew }
            : undefined
        }
      />
    );
  }

  /** Counted as in the understaffed list of the dashboard; only a cancelled shift has a status of its own. */
  const staffing = (shift: Shift): { badge: string; label: string } => {
    if (shift.status === 'cancelled') return { badge: 'bg-secondary', label: t('shifts.table.cancelled') };
    const missing = shift.minStaff - shift.assignedStaff;
    return missing > 0
      ? { badge: 'bg-danger', label: t('schedule.needMore', { count: missing }) }
      : { badge: 'bg-success', label: t('shifts.table.staffed') };
  };

  return (
    <div className="row">
      {shifts.map((shift) => {
        const deptName =
          shift.departmentName ||
          (shift.departmentId ? departmentNameById.get(Number(shift.departmentId)) : '') ||
          t('shifts.table.unknownDepartment');
        const dateStr = toLocalDateString(shift.date);
        const isArchived = archivedScheduleIds.has(Number(shift.scheduleId));
        const isCancelled = shift.status === 'cancelled';
        const { badge, label } = staffing(shift);

        return (
          <div key={shift.id} className="col-md-6 col-lg-4 mb-4">
            <div className="card h-100">
              <div className="card-header d-flex justify-content-between align-items-center">
                <h6 className="mb-0">{`${deptName} ${dateStr}`}</h6>
                {(!isArchived || (onManageStaff && !isCancelled)) && (
                  <Dropdown
                    toggleClassName="btn btn-sm btn-outline-secondary"
                    toggleLabel={t('shifts.table.shiftActionsAriaLabel')}
                    toggleContent={<i className="bi bi-three-dots" aria-hidden="true"></i>}
                    alignEnd
                  >
                    {!isArchived && !isCancelled && (
                      <li role="none">
                        <button
                          className="dropdown-item"
                          role="menuitem"
                          type="button"
                          onClick={() => onEdit(shift)}
                        >
                          <i className="bi bi-pencil me-2" aria-hidden="true"></i>{t('common.edit')}
                        </button>
                      </li>
                    )}
                    {onManageStaff && !isCancelled && (
                      <li role="none">
                        <button
                          className="dropdown-item"
                          role="menuitem"
                          type="button"
                          onClick={() => onManageStaff(shift)}
                        >
                          <i className="bi bi-people me-2" aria-hidden="true"></i>{t('shifts.table.staff')}
                        </button>
                      </li>
                    )}
                    {!isArchived && !isCancelled && (
                      <>
                        <li role="separator">
                          <hr className="dropdown-divider" />
                        </li>
                        <li role="none">
                          <button
                            className="dropdown-item"
                            role="menuitem"
                            type="button"
                            onClick={() => onCancel(shift)}
                          >
                            <i className="bi bi-x-circle me-2" aria-hidden="true"></i>{t('shifts.cancelShift.title')}
                          </button>
                        </li>
                      </>
                    )}
                    {!isArchived && (
                      <li role="none">
                        <button
                          className="dropdown-item text-danger"
                          role="menuitem"
                          type="button"
                          onClick={() => onDelete(shift.id!)}
                        >
                          <i className="bi bi-trash me-2" aria-hidden="true"></i>{t('common.delete')}
                        </button>
                      </li>
                    )}
                  </Dropdown>
                )}
              </div>
              <div className="card-body">
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <span className="badge bg-primary">{deptName}</span>
                  <span className={`badge ${badge}`}>{label}</span>
                </div>
                <div className="row g-2">
                  <div className="col-6">
                    <strong>{t('shifts.table.date')}</strong>
                    <br />
                    <span className="text-muted">{dateStr}</span>
                  </div>
                  <div className="col-6">
                    <strong>{t('shifts.table.time')}</strong>
                    <br />
                    <span className="text-muted">{formatShiftTime(shift)}</span>
                  </div>
                  <div className="col-6">
                    <strong>{t('shifts.table.duration')}</strong>
                    <br />
                    <span className="text-muted">{formatShiftDuration(shift.startTime, shift.endTime, shift.breakMinutes)}</span>
                    {shift.breakMinutes > 0 && (
                      <div className="small text-muted">{t('shifts.breakLength', { minutes: shift.breakMinutes })}</div>
                    )}
                  </div>
                  <div className="col-6">
                    <strong>{t('shifts.table.requiredStaff')}</strong>
                    <br />
                    <span className="text-muted">
                      {shift.minStaff ?? 0}
                      {shift.maxStaff ? ` – ${shift.maxStaff}` : ''}
                    </span>
                  </div>
                </div>
                {shift.templateName && (
                  <div className="mt-3">
                    <strong>{t('shifts.table.template')}</strong>
                    <br />
                    <span className="text-muted">{shift.templateName}</span>
                  </div>
                )}
                {shift.notes && (
                  <div className="mt-3">
                    <strong>{t('shifts.table.notes')}</strong>
                    <br />
                    <span className="text-muted">{shift.notes}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default ShiftTable;
