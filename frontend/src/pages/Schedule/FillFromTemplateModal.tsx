/**
 * FillFromTemplateModal — fills a draft schedule from a shift template.
 *
 * The browser's own date limits keep the range inside the schedule's period;
 * the shared schema the server validates with covers the rest.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createShiftsFromTemplateBody, type CreateShiftsFromTemplateRequest } from '@staff-scheduler/shared';
import ErrorAlert from '../../components/ErrorAlert';
import { useShiftTemplatesQuery } from '../../hooks/useShiftTemplates';
import type { Schedule } from '../../types';
import { formatTime, toLocalDateString } from '../../utils/format';
import { WEEKDAY_KEYS } from '../Schedule/MonthView';

interface Props {
  schedule: Schedule;
  isFilling: boolean;
  fillError: string | null;
  onClose: () => void;
  onSubmit: (values: CreateShiftsFromTemplateRequest) => void;
}

const DAY_MS = 86_400_000;

const countDays = (startDate: string, endDate: string, daysOfWeek: number[]): number => {
  let count = 0;
  for (let ms = Date.parse(startDate); ms <= Date.parse(endDate); ms += DAY_MS) {
    if (daysOfWeek.includes(new Date(ms).getUTCDay())) count++;
  }
  return count;
};

const FillFromTemplateModal: React.FC<Props> = ({ schedule, isFilling, fillError, onClose, onSubmit }) => {
  const { t } = useTranslation();
  const periodStart = toLocalDateString(schedule.startDate);
  const periodEnd = toLocalDateString(schedule.endDate);
  const templatesQuery = useShiftTemplatesQuery();
  const templates = (templatesQuery.data ?? []).filter((template) => template.departmentId === schedule.departmentId);

  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm<CreateShiftsFromTemplateRequest>({
    resolver: zodResolver(createShiftsFromTemplateBody),
    defaultValues: { startDate: periodStart, endDate: periodEnd, daysOfWeek: [1, 2, 3, 4, 5] },
  });
  const { startDate, endDate, daysOfWeek } = watch();

  const toggleDay = (day: number) =>
    setValue('daysOfWeek', daysOfWeek.includes(day) ? daysOfWeek.filter((d) => d !== day) : [...daysOfWeek, day], {
      shouldValidate: true,
    });

  return (
    <div
      className="modal show d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fill-from-template-title"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title" id="fill-from-template-title">
              {t('schedule.fill.title', { name: schedule.name })}
            </h5>
            <button
              type="button"
              className="btn-close"
              aria-label={t('common.close')}
              disabled={isFilling}
              onClick={onClose}
            ></button>
          </div>
          <form onSubmit={handleSubmit(onSubmit)}>
            <div className="modal-body">
              {fillError && <ErrorAlert message={fillError} />}
              {templatesQuery.isError && <ErrorAlert error={templatesQuery.error} onRetry={templatesQuery.refetch} />}
              <div className="mb-3">
                <label htmlFor="fill-template" className="form-label">{t('schedule.fill.template')}</label>
                <select
                  id="fill-template"
                  className="form-select"
                  required
                  disabled={isFilling}
                  {...register('templateId', { valueAsNumber: true })}
                >
                  <option value="">
                    {templatesQuery.isSuccess && templates.length === 0
                      ? t('schedule.fill.noTemplates')
                      : t('schedule.fill.chooseTemplate')}
                  </option>
                  {templates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {`${template.name} (${formatTime(template.startTime)} - ${formatTime(template.endTime)})`}
                    </option>
                  ))}
                </select>
              </div>
              <div className="row">
                <div className="col-md-6 mb-3">
                  <label htmlFor="fill-start" className="form-label">{t('schedule.createModal.startDate')}</label>
                  <input
                    id="fill-start"
                    type="date"
                    className="form-control"
                    required
                    min={periodStart}
                    max={periodEnd}
                    disabled={isFilling}
                    {...register('startDate')}
                  />
                </div>
                <div className="col-md-6 mb-3">
                  <label htmlFor="fill-end" className="form-label">{t('schedule.createModal.endDate')}</label>
                  <input
                    id="fill-end"
                    type="date"
                    className="form-control"
                    required
                    min={startDate || periodStart}
                    max={periodEnd}
                    disabled={isFilling}
                    {...register('endDate')}
                  />
                </div>
              </div>
              <fieldset className="mb-3">
                <legend className="form-label fs-6">{t('schedule.fill.weekdays')}</legend>
                {WEEKDAY_KEYS.map((key, day) => (
                  <div key={key} className="form-check form-check-inline">
                    <input
                      id={`fill-day-${day}`}
                      type="checkbox"
                      className="form-check-input"
                      checked={daysOfWeek.includes(day)}
                      disabled={isFilling}
                      onChange={() => toggleDay(day)}
                    />
                    <label htmlFor={`fill-day-${day}`} className="form-check-label">
                      {t(key)}
                    </label>
                  </div>
                ))}
                {errors.daysOfWeek && <div className="text-danger small">{t('schedule.fill.weekdayRequired')}</div>}
              </fieldset>
              <p className="mb-0">
                {t('schedule.fill.preview', { shifts: countDays(startDate, endDate, daysOfWeek) })}
              </p>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" onClick={onClose} disabled={isFilling}>
                {t('common.cancel')}
              </button>
              <button type="submit" className="btn btn-primary" disabled={isFilling}>
                {t('schedule.fill.submit')}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default FillFromTemplateModal;
