/**
 * HolidaysTab — the public holidays of an org unit, which do not use up the
 * leave of its people. Those of the units above are listed too, and removed there.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { publicHolidayBody } from '@staff-scheduler/shared';
import type { AddHolidayInput, OrgUnit } from '../../services/orgService';
import { useHolidayMutations, useHolidaysQuery } from '../../hooks/useOrg';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';

interface Props {
  units: OrgUnit[];
  canManage: boolean;
}

const HolidaysTab: React.FC<Props> = ({ units, canManage }) => {
  const { t } = useTranslation();
  const [unitId, setUnitId] = useState<number | null>(null);
  const holidays = useHolidaysQuery(unitId);
  const { add, remove } = useHolidayMutations();
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<AddHolidayInput>({
    resolver: zodResolver(publicHolidayBody),
    defaultValues: { date: '', name: '' },
  });

  return (
    <div className="card">
      <div className="card-body">
        {(add.error ?? remove.error) && <ErrorAlert error={add.error ?? remove.error} />}
        <div className="col-md-6 mb-3">
          <label className="form-label" htmlFor="holiday-unit">{t('memberList.orgUnit')}</label>
          <select
            id="holiday-unit"
            className="form-select"
            value={unitId ?? ''}
            onChange={(e) => setUnitId(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">{t('memberList.select')}</option>
            {units.map((u) => (
              <option key={u.id} value={u.id}>{u.name}</option>
            ))}
          </select>
        </div>

        {unitId !== null && (
          <>
            {canManage && (
              <form
                className="row g-2 align-items-end mb-3"
                onSubmit={handleSubmit((values) => add.mutate({ unitId, ...values }, { onSuccess: () => reset() }))}
              >
                <div className="col-auto">
                  <label className="form-label" htmlFor="holiday-date">{t('holidays.date')}</label>
                  <input
                    id="holiday-date"
                    type="date"
                    className={`form-control${errors.date ? ' is-invalid' : ''}`}
                    {...register('date')}
                    required
                  />
                  {errors.date && <div className="invalid-feedback">{errors.date.message}</div>}
                </div>
                <div className="col-md-4">
                  <label className="form-label" htmlFor="holiday-name">{t('holidays.name')}</label>
                  <input
                    id="holiday-name"
                    className={`form-control${errors.name ? ' is-invalid' : ''}`}
                    {...register('name')}
                    required
                  />
                  {errors.name && <div className="invalid-feedback">{errors.name.message}</div>}
                </div>
                <div className="col-auto">
                  <button className="btn btn-primary" disabled={add.isPending}>{t('holidays.add')}</button>
                </div>
              </form>
            )}

            <QueryState
              isLoading={holidays.isLoading}
              isError={holidays.isError}
              error={holidays.error}
              onRetry={holidays.refetch}
              isEmpty={(holidays.data?.length ?? 0) === 0}
              empty={<p className="text-muted">{t('holidays.empty')}</p>}
            >
              <div className="table-responsive">
                <table className="table table-sm align-middle">
                  <thead>
                    <tr>
                      <th scope="col">{t('holidays.date')}</th>
                      <th scope="col">{t('holidays.name')}</th>
                      <th scope="col">{t('memberList.orgUnit')}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {(holidays.data ?? []).map((h) => (
                      <tr key={h.id}>
                        <td>{h.date}</td>
                        <td>{h.name}</td>
                        <td>{h.orgUnitName}</td>
                        <td className="text-end">
                          {canManage && h.orgUnitId === unitId && (
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              aria-label={t('holidays.remove', { name: h.name, date: h.date })}
                              onClick={() => remove.mutate(h.id)}
                              disabled={remove.isPending}
                            >
                              {t('common.delete')}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </QueryState>
          </>
        )}
      </div>
    </div>
  );
};

export default HolidaysTab;
