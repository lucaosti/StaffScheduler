/**
 * ProfileSection — Work preferences tab for the Settings page.
 *
 * Read-only by design (#843). The tab used to offer an editable minimum-rest
 * field and three preferred-shift checkboxes behind a "Save Work Settings"
 * button that did nothing and then reported "Work preferences saved
 * successfully". Neither value has anywhere to go: `user_preferences` has no
 * rest-hours column, and `preferredShifts` takes shift template IDs, not the
 * hardcoded display names the checkboxes used. Wiring preferred shifts to the
 * real templates is a feature of its own; until then the controls are absent
 * rather than pretending.
 *
 * What remains is the working-time limits that apply today, whichever of the
 * contract, the policies or the preferences states them (#884). They are
 * shown, not editable — they are hard constraints the optimizer enforces and
 * legally bounded in most jurisdictions, so a manager sets them.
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
                </div>
              )}
            </QueryState>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ProfileSection;
