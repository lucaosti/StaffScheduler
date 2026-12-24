/**
 * The org unit new accounts will belong to. Required: a person in none has no
 * manager to decide their requests.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgUnitsQuery } from '../hooks/useOrg';
import ErrorAlert from './ErrorAlert';

interface Props {
  value: number | undefined;
  onChange: (unitId: number | undefined) => void;
}

const OrgUnitSelect: React.FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation();
  const id = useId();
  const { data, isError, error, refetch } = useOrgUnitsQuery();
  const units = data?.units.filter((unit) => unit.isActive);

  if (isError) return <ErrorAlert error={error} onRetry={refetch} />;
  return (
    <>
      <label className="form-label" htmlFor={id}>{t('orgUnitSelect.label')}</label>
      <select
        id={id}
        className="form-select"
        value={value ?? ''}
        onChange={(e) => onChange(Number(e.target.value) || undefined)}
        required
      >
        <option value="">{t('orgUnitSelect.choose')}</option>
        {units?.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
      </select>
      {units?.length === 0 && <div className="form-text">{t('orgUnitSelect.none')}</div>}
    </>
  );
};

export default OrgUnitSelect;
