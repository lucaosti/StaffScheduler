/**
 * The first and last day of a list, for the page that asks the server for it.
 * A cleared field leaves that side open.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';

export interface DateRange {
  startDate?: string;
  endDate?: string;
}

interface Props {
  value: DateRange;
  onChange: (range: DateRange) => void;
}

const DateRangeFields: React.FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="d-flex flex-wrap gap-3">
      {(['startDate', 'endDate'] as const).map((side) => (
        <div key={side} className="d-flex align-items-center gap-2">
          <label htmlFor={`${id}-${side}`}>{t(`common.${side}`)}</label>
          <input
            id={`${id}-${side}`}
            type="date"
            className="form-control"
            value={value[side] ?? ''}
            onChange={(event) => onChange({ ...value, [side]: event.target.value || undefined })}
          />
        </div>
      ))}
    </div>
  );
};

export default DateRangeFields;
