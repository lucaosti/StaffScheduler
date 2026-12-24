/**
 * CreateScheduleModal — modal form for creating a schedule, and for editing or
 * copying the one given as `source`. The department of an existing schedule
 * never changes, and the server writes the notes of a copy, so those fields
 * are not offered there.
 *
 * WHY REACT HOOK FORM + THE SHARED ZOD SCHEMA
 * -------------------------------------------
 * This form validates against `createScheduleBody` from `@staff-scheduler/shared`
 * — the exact schema the backend validates the request with. Reusing it via
 * `zodResolver` means the client and server agree on the rules by construction:
 * a field the API would reject (empty name, non-positive department, end date
 * before start) is caught here before a request is sent, and the two can never
 * drift because there is only one schema. React Hook Form manages the field
 * state, wiring and error display so the component holds no manual value state.
 *
 * The parent still owns the async concerns (submitting flag, server error), so
 * this component takes `isSaving`/`createError` and hands validated, typed
 * values to `onSubmit` — it never touches the API itself.
 *
 * @author Luca Ostinelli
 */

import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { createScheduleBody } from '@staff-scheduler/shared';
import type { Department } from '../../services/departmentService';
import type { Schedule } from '../../types';

export type CreateScheduleValues = z.infer<typeof createScheduleBody>;

export interface ScheduleSource {
  mode: 'edit' | 'duplicate';
  schedule: Schedule;
}

const EMPTY = { name: '', startDate: '', endDate: '', notes: '' };

/** A copy starts without dates: its period has to be another one. */
const initialValues = (source: ScheduleSource | null) => {
  if (!source) return EMPTY;
  const { name, departmentId, startDate, endDate, notes } = source.schedule;
  return source.mode === 'duplicate'
    ? { ...EMPTY, name, departmentId }
    : { name, departmentId, startDate: String(startDate).slice(0, 10), endDate: String(endDate).slice(0, 10), notes: notes ?? '' };
};

interface Props {
  show: boolean;
  source: ScheduleSource | null;
  departments: Department[];
  isSaving: boolean;
  createError: string | null;
  onClose: () => void;
  onSubmit: (values: CreateScheduleValues) => void;
}

const CreateScheduleModal: React.FC<Props> = ({
  show,
  source,
  departments,
  isSaving,
  createError,
  onClose,
  onSubmit,
}) => {
  const { t } = useTranslation();
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<CreateScheduleValues>({
    resolver: zodResolver(createScheduleBody),
    defaultValues: EMPTY,
  });
  const editing = source?.mode === 'edit';
  const title = editing
    ? t('schedule.createModal.editTitle')
    : source
      ? t('schedule.createModal.duplicateTitle')
      : t('schedule.createModal.title');

  // Reset the fields whenever the modal is (re)opened so a previous draft or the
  // last submission never leaks into a fresh create.
  useEffect(() => {
    if (show) reset(initialValues(source));
  }, [show, source, reset]);

  if (!show) return null;

  return (
    <div
      className="modal show d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-schedule-title"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog modal-lg">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title" id="create-schedule-title">
              {title}
            </h5>
            <button
              type="button"
              className="btn-close"
              aria-label={t('common.close')}
              disabled={isSaving}
              onClick={onClose}
            ></button>
          </div>
          <form onSubmit={handleSubmit(onSubmit)} noValidate>
            <div className="modal-body">
              {createError && (
                <div className="alert alert-danger" role="alert">
                  {createError}
                </div>
              )}
              <div className="mb-3">
                <label htmlFor="schedule-name" className="form-label">
                  {t('schedule.createModal.name')}
                </label>
                <input
                  id="schedule-name"
                  type="text"
                  className={`form-control${errors.name ? ' is-invalid' : ''}`}
                  placeholder={t('schedule.createModal.namePlaceholder')}
                  disabled={isSaving}
                  {...register('name')}
                />
                {errors.name && <div className="invalid-feedback">{errors.name.message}</div>}
              </div>
              <div className="row">
                <div className="col-md-6 mb-3">
                  <label htmlFor="schedule-start" className="form-label">
                    {t('schedule.createModal.startDate')}
                  </label>
                  <input
                    id="schedule-start"
                    type="date"
                    className={`form-control${errors.startDate ? ' is-invalid' : ''}`}
                    disabled={isSaving}
                    {...register('startDate')}
                  />
                  {errors.startDate && (
                    <div className="invalid-feedback">{errors.startDate.message}</div>
                  )}
                </div>
                <div className="col-md-6 mb-3">
                  <label htmlFor="schedule-end" className="form-label">
                    {t('schedule.createModal.endDate')}
                  </label>
                  <input
                    id="schedule-end"
                    type="date"
                    className={`form-control${errors.endDate ? ' is-invalid' : ''}`}
                    disabled={isSaving}
                    {...register('endDate')}
                  />
                  {errors.endDate && (
                    <div className="invalid-feedback">{errors.endDate.message}</div>
                  )}
                </div>
              </div>
              {!source && (
                <div className="mb-3">
                  <label htmlFor="schedule-department" className="form-label">
                    {t('schedule.createModal.department')}
                  </label>
                  <select
                    id="schedule-department"
                    className={`form-select${errors.departmentId ? ' is-invalid' : ''}`}
                    disabled={isSaving || departments.length === 0}
                    defaultValue=""
                    {...register('departmentId', { valueAsNumber: true })}
                  >
                    <option value="" disabled>
                      {departments.length === 0
                        ? t('schedule.createModal.noDepartmentsAvailable')
                        : t('schedule.createModal.selectDepartment')}
                    </option>
                    {departments.map((d) => (
                      <option key={d.id} value={String(d.id)}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                  {errors.departmentId && (
                    <div className="invalid-feedback">{t('schedule.createModal.departmentRequired')}</div>
                  )}
                </div>
              )}
              {source?.mode !== 'duplicate' && (
                <div className="mb-3">
                  <label htmlFor="schedule-description" className="form-label">
                    {t('schedule.createModal.description')}
                  </label>
                  <textarea
                    id="schedule-description"
                    className="form-control"
                    rows={2}
                    placeholder={t('schedule.createModal.descriptionPlaceholder')}
                    disabled={isSaving}
                    {...register('notes')}
                  />
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onClose}
                disabled={isSaving}
              >
                {t('common.cancel')}
              </button>
              <button type="submit" className="btn btn-primary" disabled={isSaving}>
                {isSaving && <span className="spinner-border spinner-border-sm me-2" role="status"></span>}
                {editing ? t('common.save') : title}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default CreateScheduleModal;
