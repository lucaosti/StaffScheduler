/**
 * EmployeeLimitsModal — the working-time limits that apply to a person today,
 * where each comes from, and the person's own values. It stays open after a
 * save, because the value that applies can still be another one.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { upsertPreferencesBody } from '@staff-scheduler/shared';
import type { Employee } from '../../types';
import type { SavePersonLimitsBody } from '../../services/preferencesService';
import { usePersonLimitsQuery, useSavePersonLimits } from '../../hooks/usePreferences';
import FormModal from '../../components/FormModal';
import QueryState from '../../components/QueryState';

interface Props {
  employee: Employee;
  onClose: () => void;
}

const LIMITS = ['maxHoursPerWeek', 'maxConsecutiveDays', 'minRestHoursBetweenShifts'] as const;
const EDITABLE = [
  { field: 'maxHoursPerWeek', max: 168 },
  { field: 'maxConsecutiveDays', max: 14 },
] as const;

const EmployeeLimitsModal: React.FC<Props> = ({ employee, onClose }) => {
  const { t } = useTranslation();
  const query = usePersonLimitsQuery(Number(employee.id));
  const save = useSavePersonLimits(Number(employee.id));
  // Without a stored value the form starts from what applies, so that saving
  // one limit does not change the other.
  const own = query.data && {
    maxHoursPerWeek: query.data.preferences?.maxHoursPerWeek ?? query.data.limits.maxHoursPerWeek.value,
    maxConsecutiveDays: query.data.preferences?.maxConsecutiveDays ?? query.data.limits.maxConsecutiveDays.value,
  };
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<SavePersonLimitsBody>({ resolver: zodResolver(upsertPreferencesBody), values: own });

  return (
    <FormModal
      title={t('employees.limits.title', { name: `${employee.firstName} ${employee.lastName}` })}
      error={save.error}
      isSaving={save.isPending}
      onSubmit={handleSubmit((values) => {
        if (query.data) save.mutate(values);
      })}
      onClose={onClose}
    >
      <QueryState isLoading={query.isLoading} isError={query.isError} error={query.error} onRetry={query.refetch}>
        {query.data && (
          <>
            {save.isSuccess && <p className="alert alert-success" role="status">{t('employees.limits.saved')}</p>}
            <table className="table table-sm">
              <thead>
                <tr>
                  <th scope="col">{t('employees.limits.limit')}</th>
                  <th scope="col">{t('employees.limits.today')}</th>
                  <th scope="col">{t('employees.limits.source')}</th>
                </tr>
              </thead>
              <tbody>
                {LIMITS.map((limit) => (
                  <tr key={limit}>
                    <th scope="row" className="fw-normal">{t(`employees.limits.${limit}`)}</th>
                    <td>{query.data.limits[limit].value}</td>
                    <td>{t(`employees.limits.sources.${query.data.limits[limit].source}`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <h6>{t('employees.limits.own')}</h6>
            <p className="form-text">{t('employees.limits.help')}</p>
            {EDITABLE.map(({ field, max }) => (
              <div className="mb-3" key={field}>
                <label htmlFor={`limit-${field}`} className="form-label">{t(`employees.limits.${field}`)}</label>
                <input
                  id={`limit-${field}`}
                  type="number"
                  className={`form-control${errors[field] ? ' is-invalid' : ''}`}
                  {...register(field, { valueAsNumber: true })}
                />
                {errors[field] && (
                  <div className="invalid-feedback">{t('employees.limits.range', { max })}</div>
                )}
              </div>
            ))}
          </>
        )}
      </QueryState>
    </FormModal>
  );
};

export default EmployeeLimitsModal;
