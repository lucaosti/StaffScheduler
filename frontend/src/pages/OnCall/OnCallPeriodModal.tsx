/**
 * OnCallPeriodModal — create an on-call period, or edit the one given. The
 * department of an existing period never changes, so it is not offered there.
 *
 * Mounted by the page only while open, so its fields always start from the
 * period being edited.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { createOnCallPeriodBody } from '@staff-scheduler/shared';
import FormModal from '../../components/FormModal';
import { useDepartmentsQuery } from '../../hooks/useDepartments';
import { useOnCallMutations } from '../../hooks/useOnCall';
import type { OnCallPeriod } from '../../services/onCallService';
import { formatTime } from '../../utils/format';

type PeriodValues = z.infer<typeof createOnCallPeriodBody>;

interface Field {
  name: 'date' | 'startTime' | 'endTime' | 'minStaff' | 'maxStaff';
  label: string;
  type: 'date' | 'time' | 'number';
}

const ROWS: Field[][] = [
  [{ name: 'date', label: 'onCall.columns.date', type: 'date' }],
  [
    { name: 'startTime', label: 'onCall.startTime', type: 'time' },
    { name: 'endTime', label: 'onCall.endTime', type: 'time' },
  ],
  [
    { name: 'minStaff', label: 'onCall.minStaff', type: 'number' },
    { name: 'maxStaff', label: 'onCall.maxStaff', type: 'number' },
  ],
];

interface Props {
  period?: OnCallPeriod;
  onSaved: (date: string) => void;
  onClose: () => void;
}

const OnCallPeriodModal: React.FC<Props> = ({ period, onSaved, onClose }) => {
  const { t } = useTranslation();
  const { create, update } = useOnCallMutations();
  const save = period ? update : create;
  const departments = useDepartmentsQuery(!period);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<PeriodValues>({
    resolver: zodResolver(createOnCallPeriodBody),
    defaultValues: period
      ? {
          departmentId: period.departmentId,
          date: period.date,
          startTime: formatTime(period.startTime),
          endTime: formatTime(period.endTime),
          minStaff: period.minStaff,
          maxStaff: period.maxStaff,
          notes: period.notes ?? '',
        }
      : { date: '', startTime: '', endTime: '', minStaff: 1, maxStaff: 2, notes: '' },
  });

  const submit = ({ departmentId, ...fields }: PeriodValues) => {
    const onSuccess = () => onSaved(fields.date);
    if (period) update.mutate({ id: period.id, ...fields }, { onSuccess });
    else create.mutate({ departmentId, ...fields }, { onSuccess });
  };

  const field = ({ name, label, type }: Field) => (
    <div className="col-6 mb-3" key={name}>
      <label htmlFor={`oncall-${name}`} className="form-label">{t(label)}</label>
      <input
        id={`oncall-${name}`}
        type={type}
        min={type === 'number' ? 1 : undefined}
        className={`form-control${errors[name] ? ' is-invalid' : ''}`}
        {...register(name, type === 'number' ? { valueAsNumber: true } : {})}
      />
      {errors[name] && <div className="invalid-feedback">{errors[name].message}</div>}
    </div>
  );

  return (
    <FormModal
      title={period ? t('onCall.editPeriod') : t('onCall.newPeriod')}
      error={save.error}
      isSaving={save.isPending}
      onSubmit={handleSubmit(submit)}
      onClose={onClose}
    >
      {!period && (
        <div className="mb-3">
          <label htmlFor="oncall-department" className="form-label">{t('onCall.columns.department')}</label>
          <select
            id="oncall-department"
            className={`form-select${errors.departmentId ? ' is-invalid' : ''}`}
            defaultValue=""
            {...register('departmentId', { valueAsNumber: true })}
          >
            <option value="" disabled>{t('schedule.createModal.selectDepartment')}</option>
            {(departments.data ?? []).map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
          {errors.departmentId && (
            <div className="invalid-feedback">{t('schedule.createModal.departmentRequired')}</div>
          )}
        </div>
      )}
      {ROWS.map((row) => (
        <div className="row" key={row[0].name}>{row.map(field)}</div>
      ))}
      <div className="mb-3">
        <label htmlFor="oncall-notes" className="form-label">{t('onCall.notes')}</label>
        <textarea id="oncall-notes" className="form-control" rows={2} {...register('notes')} />
      </div>
    </FormModal>
  );
};

export default OnCallPeriodModal;
