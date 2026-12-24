/**
 * Picks a shift: a day, then one of that day's shifts. A list of all the shifts
 * of a period would be too long to choose from.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShiftsInRange } from '../hooks/useShifts';
import { formatTime, todayIso } from '../utils/format';
import ErrorAlert from './ErrorAlert';

interface Props {
  /** The id of the shift, or '' while none is chosen. */
  value: string;
  onChange: (shiftId: string) => void;
}

const ShiftSelect: React.FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation();
  const [day, setDay] = useState(todayIso());
  const { data, isError, error, refetch } = useShiftsInRange({ startDate: day, endDate: day }, { enabled: day !== '' });

  if (isError) return <ErrorAlert error={error} onRetry={refetch} />;
  return (
    <div className="input-group">
      <input
        type="date"
        className="form-control"
        aria-label={t('shiftSelect.day')}
        value={day}
        onChange={(e) => {
          setDay(e.target.value);
          onChange('');
        }}
        required
      />
      <select
        className="form-select"
        aria-label={t('shiftSelect.label')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required
      >
        <option value="">{data?.length === 0 ? t('shiftSelect.none') : t('shiftSelect.choose')}</option>
        {(data ?? []).map((shift) => (
          <option key={shift.id} value={shift.id}>
            {t('shiftSwaps.shiftOptionLabel', {
              shift: t('common.timeRange', { start: formatTime(shift.startTime), end: formatTime(shift.endTime) }),
              department: shift.departmentName ?? '',
            })}
          </option>
        ))}
      </select>
    </div>
  );
};

export default ShiftSelect;
