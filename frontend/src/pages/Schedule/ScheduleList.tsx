/**
 * ScheduleList — List of schedule cards with fill/generate/publish/archive actions.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Schedule } from '../../types';
import EmptyState from '../../components/EmptyState';

interface Props {
  schedules: Schedule[];
  /** Absent when the user may not create shifts. */
  onFillFromTemplate?: (schedule: Schedule) => void;
  onGenerate: (schedule: Schedule) => void;
  onPublish: (id: string | number) => void;
  onArchive: (id: string | number) => void;
  onCreateNew: () => void;
}

// The badge shows the raw status word (draft/published/archived), which the
// existing test suite asserts on verbatim (`getByText('draft')`, etc.) — kept
// untranslated on purpose rather than routed through `t()`, unlike the
// prose labels elsewhere on this page.
const ScheduleList: React.FC<Props> = ({
  schedules,
  onFillFromTemplate,
  onGenerate,
  onPublish,
  onArchive,
  onCreateNew,
}) => {
  const { t } = useTranslation();

  if (schedules.length === 0) {
    return (
      <EmptyState
        icon="bi-calendar3"
        title={t('schedule.list.emptyTitle')}
        message={t('schedule.list.emptyMessage')}
        action={{ label: t('schedule.newSchedule'), onClick: onCreateNew }}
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
                <button
                  className="btn btn-sm btn-outline-success"
                  type="button"
                  onClick={() => onGenerate(schedule)}
                >
                  <i className="bi bi-magic me-1"></i>{t('schedule.generate')}
                </button>
                {schedule.status === 'draft' && (
                  <button
                    className="btn btn-sm btn-outline-primary"
                    type="button"
                    onClick={() => onPublish(schedule.id)}
                  >
                    <i className="bi bi-cloud-upload me-1"></i>{t('schedule.list.publish')}
                  </button>
                )}
                {schedule.status !== 'archived' && (
                  <button
                    className="btn btn-sm btn-outline-secondary"
                    type="button"
                    onClick={() => onArchive(schedule.id)}
                  >
                    <i className="bi bi-archive me-1"></i>{t('schedule.list.archive')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

export default ScheduleList;
