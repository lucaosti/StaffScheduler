/**
 * Form a reviewer uses to correct the times of an attendance record.
 *
 * It does not use the shared `correctAttendanceBody` as its resolver: that
 * schema takes moments with an offset, and `datetime-local` inputs hold local
 * times without one. The server applies it, and its message is shown here.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import ErrorAlert from '../../components/ErrorAlert';
import type { AttendanceRecord } from '../../types';
import type { AttendanceCorrection } from '../../services/attendanceService';
import { toLocalDateString } from '../../utils/format';

interface Props {
  record: AttendanceRecord;
  isSaving: boolean;
  error: unknown;
  onClose: () => void;
  onSubmit: (correction: AttendanceCorrection) => void;
}

type Moment = AttendanceRecord['clockOut'];

/** The value of a `datetime-local` input for a moment. */
const toInput = (moment: Moment): string => {
  if (!moment) return '';
  const date = new Date(moment);
  const twoDigits = (n: number) => String(n).padStart(2, '0');
  return `${toLocalDateString(date)}T${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
};

/** An untouched input keeps the recorded moment, whose seconds it cannot show. */
const toMoment = (input: string, recorded: Moment): string =>
  new Date(recorded && input === toInput(recorded) ? recorded : input).toISOString();

const CorrectRecordModal: React.FC<Props> = ({ record, isSaving, error, onClose, onSubmit }) => {
  const { t } = useTranslation();
  const { register, handleSubmit } = useForm({
    defaultValues: { clockIn: toInput(record.clockIn), clockOut: toInput(record.clockOut), reason: '' },
  });

  const submit = handleSubmit((values) =>
    onSubmit({
      clockIn: toMoment(values.clockIn, record.clockIn),
      clockOut: toMoment(values.clockOut, record.clockOut),
      reason: values.reason,
    })
  );

  return (
    <div
      className="modal show d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby="correct-record-title"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog">
        <form className="modal-content" onSubmit={submit}>
          <div className="modal-header">
            <h5 className="modal-title" id="correct-record-title">{t('attendance.correctTitle')}</h5>
            <button type="button" className="btn-close" aria-label={t('common.close')} onClick={onClose}></button>
          </div>
          <div className="modal-body">
            {Boolean(error) && <ErrorAlert error={error} />}
            <div className="mb-3">
              <label htmlFor="correct-clock-in" className="form-label">{t('attendance.columns.clockIn')}</label>
              <input id="correct-clock-in" type="datetime-local" className="form-control" required {...register('clockIn')} />
            </div>
            <div className="mb-3">
              <label htmlFor="correct-clock-out" className="form-label">{t('attendance.columns.clockOut')}</label>
              <input id="correct-clock-out" type="datetime-local" className="form-control" required {...register('clockOut')} />
            </div>
            <div>
              <label htmlFor="correct-reason" className="form-label">{t('attendance.correctReason')}</label>
              <textarea id="correct-reason" className="form-control" rows={2} maxLength={2000} required {...register('reason')} />
            </div>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>{t('common.cancel')}</button>
            <button type="submit" className="btn btn-primary" disabled={isSaving}>{t('common.save')}</button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default CorrectRecordModal;
