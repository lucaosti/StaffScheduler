/**
 * The department a page shows, fed by `useDepartmentFilter`. With many
 * departments the page needs one chosen, and `ChooseDepartment` stands where
 * its lists would be.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import EmptyState from './EmptyState';
import type { useDepartmentFilter } from '../hooks/useDepartments';

interface Props {
  filter: ReturnType<typeof useDepartmentFilter>;
  /** Called after the department changes. */
  onChange?: () => void;
  className?: string;
}

const DepartmentFilter: React.FC<Props> = ({ filter, onChange, className = 'form-select' }) => {
  const { t } = useTranslation();
  return (
    <select
      className={className}
      aria-label={t('departmentFilter.label')}
      value={filter.departmentId ?? ''}
      onChange={(e) => {
        filter.setDepartmentId(Number(e.target.value) || undefined);
        onChange?.();
      }}
    >
      <option value="">{filter.hasMany ? t('departmentFilter.choose') : t('departmentFilter.all')}</option>
      {filter.departments.map((d) => (
        <option key={d.id} value={d.id}>{d.name}</option>
      ))}
    </select>
  );
};

export const ChooseDepartment: React.FC = () => {
  const { t } = useTranslation();
  return <EmptyState icon="bi-building" title={t('departmentFilter.choose')} message={t('departmentFilter.prompt')} />;
};

export default DepartmentFilter;
