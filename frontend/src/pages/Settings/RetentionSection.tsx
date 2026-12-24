/**
 * RetentionSection — how many months each type of record is kept before the
 * server deletes it. Every period starts at 0, which keeps the records.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { retentionMonths } from '@staff-scheduler/shared';
import ButtonSpinner from '../../components/ButtonSpinner';
import QueryState from '../../components/QueryState';
import { useRetentionQuery, useSaveRetention } from '../../hooks/useSystemSettings';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';

const PERIODS = ['notifications_months', 'attendance_months', 'time_off_months'] as const;

const retentionForm = z.object({
  notifications_months: retentionMonths,
  attendance_months: retentionMonths,
  time_off_months: retentionMonths,
});

const RetentionSection: React.FC = () => {
  const { t } = useTranslation();
  const retention = useRetentionQuery();
  const save = useSaveRetention();
  const { success, error, saving, run } = useSettingsSectionSave();
  const {
    register,
    handleSubmit,
    resetDefaultValues,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(retentionForm),
    values: {
      notifications_months: retention.data?.notifications_months ?? '0',
      attendance_months: retention.data?.attendance_months ?? '0',
      time_off_months: retention.data?.time_off_months ?? '0',
    },
    resetOptions: { keepDirtyValues: true },
  });

  return (
    <div className="row mt-4">
      <div className="col-lg-8">
        <div className="card">
          <div className="card-header">
            <h5 className="mb-0">{t('settings.retention.title')}</h5>
          </div>
          <div className="card-body">
            {success && <div className="alert alert-success" role="status">{success}</div>}
            {error && <div className="alert alert-danger" role="alert">{error}</div>}
            <p className="text-muted">{t('settings.retention.intro')}</p>
            <QueryState
              isLoading={retention.isLoading}
              isError={retention.isError}
              error={retention.error}
              onRetry={() => retention.refetch()}
              loadingMessage={t('settings.retention.loading')}
            >
              <form
                noValidate
                onSubmit={handleSubmit((periods) =>
                  run(
                    async () => {
                      await save.mutateAsync(periods);
                      resetDefaultValues(periods);
                    },
                    t('settings.retention.saved'),
                    t('settings.retention.failed')
                  )
                )}
              >
                {PERIODS.map((key) => (
                  <div className="col-md-6 mb-3" key={key}>
                    <label htmlFor={key} className="form-label">{t(`settings.retention.${key}`)}</label>
                    <input
                      id={key}
                      type="number"
                      min={0}
                      max={240}
                      className={`form-control${errors[key] ? ' is-invalid' : ''}`}
                      {...register(key)}
                    />
                    {errors[key] && <div className="invalid-feedback">{t('settings.retention.invalid')}</div>}
                  </div>
                ))}
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving && <ButtonSpinner />}
                  {t('common.save')}
                </button>
              </form>
            </QueryState>
          </div>
        </div>
      </div>
    </div>
  );
};

export default RetentionSection;
