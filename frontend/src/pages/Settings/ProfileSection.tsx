/**
 * ProfileSection — Work preferences tab for the Settings page.
 *
 * The working-time limits that apply today, whichever of the contract, the
 * policies or the preferences states them (#884), and the shifts the person
 * prefers or avoids (#1035). The limits are shown, not editable — they are
 * hard constraints the optimizer enforces and legally bounded in most
 * jurisdictions, so a manager sets them.
 *
 * A failed fetch shows the error (#843 review): it used to read "no limits
 * are on record", a false statement about the caller's contract.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useMyWorkingTimeLimitsQuery } from '../../hooks/usePreferences';
import QueryState from '../../components/QueryState';
import ShiftPreferencesForm from './ShiftPreferencesForm';

const ProfileSection: React.FC = () => {
  const { t } = useTranslation();
  const limitsQuery = useMyWorkingTimeLimitsQuery();
  const limits = limitsQuery.data;

  return (
    <div className="row">
      <div className="col-lg-8">
        <div className="card">
          <div className="card-header">
            <h5 className="mb-0">{t('settings.work.title')}</h5>
          </div>
          <div className="card-body">
            <h6 className="mb-3">{t('settings.work.constraints')}</h6>
            <div className="alert alert-secondary py-2 small" id="limitsSetByManager" role="note">
              <i className="bi bi-lock me-2" aria-hidden="true"></i>
              {t('settings.work.limitsNote')}
            </div>
            <QueryState
              isLoading={limitsQuery.isLoading}
              isError={limitsQuery.isError}
              error={limitsQuery.error}
              onRetry={() => limitsQuery.refetch()}
              loadingMessage={t('settings.work.loading')}
            >
              {limits && (
                <div className="row">
                  <div className="col-md-4 mb-3">
                    <label htmlFor="maxHoursPerWeek" className="form-label">{t('settings.work.maxHoursPerWeek')}</label>
                    <input
                      type="number"
                      className="form-control"
                      id="maxHoursPerWeek"
                      value={limits.maxHoursPerWeek}
                      readOnly
                      aria-describedby="limitsSetByManager"
                    />
                  </div>
                  <div className="col-md-4 mb-3">
                    <label htmlFor="maxConsecutiveDays" className="form-label">{t('settings.work.maxConsecutiveDays')}</label>
                    <input
                      type="number"
                      className="form-control"
                      id="maxConsecutiveDays"
                      value={limits.maxConsecutiveDays}
                      readOnly
                      aria-describedby="limitsSetByManager"
                    />
                  </div>
                  {limits.maxHoursPerDay !== undefined && (
                    <div className="col-md-4 mb-3">
                      <label htmlFor="maxHoursPerDay" className="form-label">{t('settings.work.maxHoursPerDay')}</label>
                      <input
                        type="number"
                        className="form-control"
                        id="maxHoursPerDay"
                        value={limits.maxHoursPerDay}
                        readOnly
                        aria-describedby="limitsSetByManager maxHoursPerDaySource"
                      />
                      <div className="form-text" id="maxHoursPerDaySource">{t('settings.work.fromContract')}</div>
                    </div>
                  )}
                  {limits.averageHours?.map(({ hours, weeks }) => (
                    <p className="mb-3" key={`${hours}/${weeks}`}>{t('settings.work.averageHours', { hours, weeks })}</p>
                  ))}
                </div>
              )}
            </QueryState>
          </div>
        </div>
        <ShiftPreferencesForm />
      </div>
    </div>
  );
};

export default ProfileSection;
