/**
 * When the signed-in person would rather work, or rather not: one choice per
 * weekday and time of day. A generated schedule follows it when the staff a
 * shift needs and every rule allow it.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useTranslation } from 'react-i18next';
import {
  shiftPreferencesBody,
  TIMES_OF_DAY,
  type ShiftPreference,
  type ShiftPreferences,
  type TimeOfDay,
} from '@staff-scheduler/shared';
import ButtonSpinner from '../../components/ButtonSpinner';
import QueryState from '../../components/QueryState';
import { useMyShiftPreferencesQuery, useSaveMyShiftPreferences } from '../../hooks/usePreferences';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';

const TIME_KEYS: Record<TimeOfDay, string> = {
  morning: 'settings.work.shifts.morning',
  afternoon: 'settings.work.shifts.afternoon',
  night: 'settings.work.shifts.night',
};

const WISHES: Array<ShiftPreference['wish']> = ['preferred', 'avoided'];

/** Empty for no preference. */
type Choice = ShiftPreference['wish'] | '';

const ShiftPreferencesForm: React.FC = () => {
  const { t, i18n } = useTranslation();
  const query = useMyShiftPreferencesQuery();
  const save = useSaveMyShiftPreferences();
  const { success, error, saving, run } = useSettingsSectionSave();
  const { handleSubmit, resetDefaultValues, setValue, watch } = useForm<ShiftPreferences>({
    resolver: zodResolver(shiftPreferencesBody),
    values: query.data,
    resetOptions: { keepDirtyValues: true },
  });
  const preferences = watch('preferences') ?? [];

  const weekdayFormat = new Intl.DateTimeFormat(i18n.language, { weekday: 'long', timeZone: 'UTC' });
  // 1 January 2023 was a Sunday, day 0.
  const weekdays = Array.from({ length: 7 }, (_, day) => weekdayFormat.format(Date.UTC(2023, 0, 1 + day)));

  const choose = (weekday: number, timeOfDay: TimeOfDay, wish: Choice) => {
    const others = preferences.filter((p) => p.weekday !== weekday || p.timeOfDay !== timeOfDay);
    setValue('preferences', wish ? [...others, { weekday, timeOfDay, wish }] : others, { shouldDirty: true });
  };

  const submit = handleSubmit((body) =>
    run(
      async () => {
        await save.mutateAsync(body);
        resetDefaultValues(body);
      },
      t('settings.work.shifts.saved'),
      t('settings.work.shifts.saveFailed')
    )
  );

  return (
    <div className="card mt-4">
      <div className="card-header">
        <h5 className="mb-0">{t('settings.work.shifts.title')}</h5>
      </div>
      <div className="card-body">
        <p className="text-muted small">{t('settings.work.shifts.help')}</p>
        {success && <div className="alert alert-success py-2" role="status">{success}</div>}
        {error && <div className="alert alert-danger py-2" role="alert">{error}</div>}
        <QueryState
          isLoading={query.isLoading}
          isError={query.isError}
          error={query.error}
          onRetry={() => query.refetch()}
          loadingMessage={t('settings.work.shifts.loading')}
        >
          <form onSubmit={submit}>
            <fieldset disabled={saving}>
              <div className="table-responsive">
                <table className="table table-sm align-middle">
                  <thead>
                    <tr>
                      <th scope="col">{t('settings.work.shifts.weekday')}</th>
                      {TIMES_OF_DAY.map((time) => (
                        <th scope="col" key={time}>
                          {t(TIME_KEYS[time])}
                          <div className="text-muted small fw-normal">{t(`${TIME_KEYS[time]}Hours`)}</div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {weekdays.map((name, weekday) => (
                      <tr key={name}>
                        <th scope="row">{name}</th>
                        {TIMES_OF_DAY.map((time) => (
                          <td key={time}>
                            <select
                              className="form-select form-select-sm"
                              aria-label={`${name}, ${t(TIME_KEYS[time])}`}
                              value={preferences.find((p) => p.weekday === weekday && p.timeOfDay === time)?.wish ?? ''}
                              onChange={(e) => choose(weekday, time, e.target.value as Choice)}
                            >
                              <option value="">{t('settings.work.shifts.none')}</option>
                              {WISHES.map((wish) => (
                                <option key={wish} value={wish}>{t(`settings.work.shifts.${wish}`)}</option>
                              ))}
                            </select>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <button type="submit" className="btn btn-primary">
                {saving && <ButtonSpinner />}
                {t('common.save')}
              </button>
            </fieldset>
          </form>
        </QueryState>
      </div>
    </div>
  );
};

export default ShiftPreferencesForm;
