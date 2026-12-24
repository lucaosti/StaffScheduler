/**
 * ScheduleList — List of schedule cards with their actions.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Schedule } from '../../types';
import ConfirmModal from '../../components/ConfirmModal';
import EmptyState from '../../components/EmptyState';
import { formatTime, toLocalDateString, todayIso } from '../../utils/format';
import type { ScheduleShift } from '../../hooks/useSchedulePage';
import ShiftLinks from './ShiftLinks';
import SoftRuleBreaches from './SoftRuleBreaches';

interface Props {
  schedules: Schedule[];
  /** Shifts of any of these schedules that still need people. */
  shortShifts?: ScheduleShift[];
  /** Shifts of any of these schedules, each with only the people on it who lack a skill it requires. */
  unskilledShifts?: ScheduleShift[];
  canAssign?: boolean;
  /** Whether to say which soft rules the schedules not over yet break. */
  showSoftRules?: boolean;
  /** Each action is offered only when its handler is given. */
  onFillFromTemplate?: (schedule: Schedule) => void;
  onGenerate?: (schedule: Schedule) => void;
  onReviewReplan?: (id: string | number) => void;
  onPublish?: (id: string | number) => void;
  onArchive?: (id: string | number) => void;
  onEdit?: (schedule: Schedule) => void;
  onDuplicate?: (schedule: Schedule) => void;
  onDelete?: (id: string | number) => void;
  onCreateNew?: () => void;
}

const times = (shift: ScheduleShift) => ({
  date: shift.date,
  start: formatTime(shift.startTime),
  end: formatTime(shift.endTime),
});

// The badge shows the raw status word (draft/published/archived), which the
// existing test suite asserts on verbatim (`getByText('draft')`, etc.) — kept
// untranslated on purpose rather than routed through `t()`, unlike the
// prose labels elsewhere on this page.
const ScheduleList: React.FC<Props> = ({
  schedules,
  shortShifts = [],
  unskilledShifts = [],
  canAssign = false,
  showSoftRules = false,
  onFillFromTemplate,
  onGenerate,
  onReviewReplan,
  onPublish,
  onArchive,
  onEdit,
  onDuplicate,
  onDelete,
  onCreateNew,
}) => {
  const { t } = useTranslation();
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const [archiving, setArchiving] = useState<Schedule | null>(null);

  if (schedules.length === 0) {
    return (
      <EmptyState
        icon="bi-calendar3"
        title={t('schedule.list.emptyTitle')}
        message={onCreateNew && t('schedule.list.emptyMessage')}
        action={onCreateNew && { label: t('schedule.newSchedule'), onClick: onCreateNew }}
      />
    );
  }

  return (
    <div className="row">
      {schedules.map((schedule) => (
        <div key={schedule.id} className="col-md-6 col-lg-4 mb-3">
          <div className="card h-100">
            <div className="card-body">
              <div className="d-flex justify-content-between align-items-start mb-2">
                <h6 className="card-title mb-0">{schedule.name}</h6>
                <span
                  className={`badge ${
                    schedule.status === 'published'
                      ? 'bg-success'
                      : schedule.status === 'draft'
                        ? 'bg-warning text-dark'
                        : 'bg-secondary'
                  }`}
                >
                  {schedule.status}
                </span>
              </div>
              <p className="card-text mb-2">
                <small className="text-muted">
                  {t('schedule.list.dateRange', {
                    start: String(schedule.startDate).slice(0, 10),
                    end: String(schedule.endDate).slice(0, 10),
                  })}
                </small>
                {schedule.departmentName && (
                  <>
                    <br />
                    <span className="badge bg-primary">{schedule.departmentName}</span>
                  </>
                )}
              </p>
              <ShiftLinks
                title={(total) => t('schedule.shortShifts.title', { total })}
                entries={shortShifts
                  .filter((s) => s.scheduleId === schedule.id)
                  .map((s) => ({
                    key: s.id,
                    shiftId: s.id,
                    label: t('schedule.shortShifts.shift', { ...times(s), assigned: s.assignedStaff, min: s.minStaff }),
                  }))}
                canAssign={canAssign}
              />
              <ShiftLinks
                title={(total) => t('schedule.unskilled.title', { total })}
                entries={unskilledShifts
                  .filter((s) => s.scheduleId === schedule.id)
                  .flatMap((s) =>
                    s.assignments.map((a) => ({
                      key: a.id,
                      shiftId: s.id,
                      label: t('schedule.unskilled.person', { ...times(s), name: a.userName }),
                    }))
                  )}
                canAssign={canAssign}
              />
              {showSoftRules && schedule.status !== 'archived' && toLocalDateString(schedule.endDate) >= todayIso() && (
                <SoftRuleBreaches scheduleId={schedule.id} />
              )}
              <div className="d-flex flex-wrap gap-2">
                {schedule.status === 'draft' && onFillFromTemplate && (
                  <button
                    className="btn btn-sm btn-outline-primary"
                    type="button"
                    onClick={() => onFillFromTemplate(schedule)}
                  >
                    <i className="bi bi-calendar-plus me-1" aria-hidden="true"></i>{t('schedule.fill.open')}
                  </button>
                )}
                {schedule.status !== 'archived' && onGenerate && (
                  <button
                    className="btn btn-sm btn-outline-success"
                    type="button"
                    onClick={() => onGenerate(schedule)}
                  >
                    <i className="bi bi-magic me-1" aria-hidden="true"></i>{t('schedule.generate')}
                  </button>
                )}
                {schedule.status === 'published' && onReviewReplan && (
                  <button
                    className="btn btn-sm btn-outline-primary"
                    type="button"
                    onClick={() => onReviewReplan(schedule.id)}
                  >
                    <i className="bi bi-arrow-left-right me-1" aria-hidden="true"></i>{t('schedule.replan.review')}
                  </button>
                )}
                {schedule.status === 'draft' && onPublish && (
                  <button
                    className="btn btn-sm btn-outline-primary"
                    type="button"
                    onClick={() => onPublish(schedule.id)}
                  >
                    <i className="bi bi-cloud-upload me-1" aria-hidden="true"></i>{t('schedule.list.publish')}
                  </button>
                )}
                {schedule.status !== 'archived' && onArchive && (
                  <button
                    className="btn btn-sm btn-outline-secondary"
                    type="button"
                    onClick={() => setArchiving(schedule)}
                  >
                    <i className="bi bi-archive me-1" aria-hidden="true"></i>{t('schedule.list.archive')}
                  </button>
                )}
                {schedule.status !== 'archived' && onEdit && (
                  <button
                    className="btn btn-sm btn-outline-secondary"
                    type="button"
                    onClick={() => onEdit(schedule)}
                  >
                    <i className="bi bi-pencil me-1" aria-hidden="true"></i>{t('common.edit')}
                  </button>
                )}
                {onDuplicate && (
                  <button
                    className="btn btn-sm btn-outline-secondary"
                    type="button"
                    onClick={() => onDuplicate(schedule)}
                  >
                    <i className="bi bi-copy me-1" aria-hidden="true"></i>{t('schedule.list.duplicate')}
                  </button>
                )}
                {schedule.status === 'draft' && onDelete && (
                  <button
                    className="btn btn-sm btn-outline-danger"
                    type="button"
                    onClick={() => setDeleting(schedule)}
                  >
                    <i className="bi bi-trash me-1" aria-hidden="true"></i>{t('common.delete')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ))}
      <ConfirmModal
        show={deleting !== null}
        title={t('schedule.list.deleteTitle')}
        message={t('schedule.list.deleteMessage', { name: deleting?.name })}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          onDelete!(deleting!.id);
          setDeleting(null);
        }}
        onCancel={() => setDeleting(null)}
      />
      <ConfirmModal
        show={archiving !== null}
        title={t('schedule.list.archiveTitle')}
        message={t('schedule.list.archiveMessage', { name: archiving?.name })}
        confirmLabel={t('schedule.list.archive')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          onArchive!(archiving!.id);
          setArchiving(null);
        }}
        onCancel={() => setArchiving(null)}
      />
    </div>
  );
};

export default ScheduleList;
