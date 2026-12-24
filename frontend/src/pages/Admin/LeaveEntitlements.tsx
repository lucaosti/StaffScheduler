/**
 * LeaveEntitlements — how many days of vacation a person has a year. Each
 * entry holds until the next one, so a change leaves the past years as they were.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { leaveEntitlementBody } from '@staff-scheduler/shared';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import { useLeaveEntitlementsQuery, useSetLeaveEntitlement } from '../../hooks/useEmploymentContracts';
import type { LeaveEntitlement } from '../../services/employmentContractService';
import { todayIso } from '../../utils/format';

const LeaveEntitlements: React.FC<{ userId: number }> = ({ userId }) => {
  const { t } = useTranslation();
  const entitlements = useLeaveEntitlementsQuery(userId);
  const save = useSetLeaveEntitlement(userId);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<LeaveEntitlement>({
    resolver: zodResolver(leaveEntitlementBody),
    defaultValues: { year: Number(todayIso().slice(0, 4)) },
  });

  return (
    <>
      <h2 className="h6">{t('admin.employmentContracts.leave.title')}</h2>
      {save.isError && <ErrorAlert error={save.error} />}
      <form className="row g-2 align-items-end mb-3" onSubmit={handleSubmit((values) => save.mutate(values))}>
        <div className="col-auto">
          <label className="form-label" htmlFor="leave-year">{t('admin.employmentContracts.leave.fromYear')}</label>
          <input
            id="leave-year"
            type="number"
            className={`form-control${errors.year ? ' is-invalid' : ''}`}
            {...register('year', { valueAsNumber: true })}
            required
          />
          {errors.year && <div className="invalid-feedback">{errors.year.message}</div>}
        </div>
        <div className="col-auto">
          <label className="form-label" htmlFor="leave-days">{t('admin.employmentContracts.leave.days')}</label>
          <input
            id="leave-days"
            type="number"
            step={0.5}
            min={0}
            className={`form-control${errors.days ? ' is-invalid' : ''}`}
            {...register('days', { valueAsNumber: true })}
            required
          />
          {errors.days && <div className="invalid-feedback">{errors.days.message}</div>}
        </div>
        <div className="col-auto">
          <button type="submit" className="btn btn-primary" disabled={save.isPending}>
            {t('admin.employmentContracts.leave.save')}
          </button>
        </div>
      </form>
      <QueryState
        isLoading={entitlements.isLoading}
        isError={entitlements.isError}
        error={entitlements.error}
        onRetry={entitlements.refetch}
        isEmpty={(entitlements.data?.length ?? 0) === 0}
        empty={<p className="text-muted">{t('admin.employmentContracts.leave.empty')}</p>}
      >
        <ul>
          {(entitlements.data ?? []).map((e) => (
            <li key={e.year}>{t('admin.employmentContracts.leave.entry', e)}</li>
          ))}
        </ul>
      </QueryState>
    </>
  );
};

export default LeaveEntitlements;
