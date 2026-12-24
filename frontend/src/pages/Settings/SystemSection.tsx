/**
 * SystemSection — System-wide configuration tab (admin only): the currency
 * every amount in the app is shown in.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { CURRENCY_CODES, updateCurrencyBody } from '@staff-scheduler/shared';
import ButtonSpinner from '../../components/ButtonSpinner';
import QueryState from '../../components/QueryState';
import { useCurrencyQuery, useSaveCurrency } from '../../hooks/useSystemSettings';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';

const SystemSection: React.FC = () => {
  const { t, i18n } = useTranslation();
  const currencyNames = new Intl.DisplayNames(i18n.language, { type: 'currency' });
  const currencyQuery = useCurrencyQuery();
  const save = useSaveCurrency();
  const { success, error, saving, run } = useSettingsSectionSave();
  const { register, handleSubmit, resetDefaultValues } = useForm({
    resolver: zodResolver(updateCurrencyBody),
    values: { currency: currencyQuery.data ?? '' },
    resetOptions: { keepDirtyValues: true },
  });

  return (
    <div className="row">
      <div className="col-lg-8">
        <div className="card">
          <div className="card-header">
            <h5 className="mb-0">{t('settings.system.title')}</h5>
          </div>
          <div className="card-body">
            {success && (
              <div className="alert alert-success" role="status">
                <i className="bi bi-check-circle me-2" aria-hidden="true"></i>
                {success}
              </div>
            )}
            {error && (
              <div className="alert alert-danger" role="alert">
                <i className="bi bi-exclamation-triangle me-2" aria-hidden="true"></i>
                {error}
              </div>
            )}
            <div className="alert alert-info">
              <i className="bi bi-info-circle me-2" aria-hidden="true"></i>
              {t('settings.system.help')}
            </div>

            <QueryState
              isLoading={currencyQuery.isLoading}
              isError={currencyQuery.isError}
              error={currencyQuery.error}
              onRetry={() => currencyQuery.refetch()}
              loadingMessage={t('settings.system.loading')}
            >
              <form
                onSubmit={handleSubmit(({ currency }) =>
                  run(
                    async () => {
                      await save.mutateAsync(currency);
                      resetDefaultValues({ currency });
                    },
                    t('settings.system.saved'),
                    t('settings.system.failed')
                  )
                )}
              >
                <div className="col-md-6 mb-3">
                  <label htmlFor="currency" className="form-label">{t('settings.system.currency')}</label>
                  <select
                    className="form-select"
                    id="currency"
                    aria-describedby="currencyHelp"
                    {...register('currency')}
                  >
                    {CURRENCY_CODES.map((code) => (
                      <option key={code} value={code}>
                        {code} — {currencyNames.of(code)}
                      </option>
                    ))}
                  </select>
                  <div id="currencyHelp" className="form-text">
                    {t('settings.system.currencyHelp')}
                  </div>
                </div>

                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving && <ButtonSpinner />}
                  {t('settings.system.save')}
                </button>
              </form>
            </QueryState>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SystemSection;
