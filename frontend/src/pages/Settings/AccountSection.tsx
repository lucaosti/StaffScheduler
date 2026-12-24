/**
 * The person's own name and phone number. The rest of their record belongs to
 * whoever manages their account.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { updateUserBody } from '@staff-scheduler/shared';
import ButtonSpinner from '../../components/ButtonSpinner';
import ErrorAlert from '../../components/ErrorAlert';
import { useUserAccountMutations } from '../../hooks/useUserAccounts';
import { useAuth } from '../../contexts/AuthContext';
import type { User } from '../../types';

const accountForm = updateUserBody.pick({ firstName: true, lastName: true, phone: true });

const FIELDS = [
  { name: 'firstName', autoComplete: 'given-name' },
  { name: 'lastName', autoComplete: 'family-name' },
  { name: 'phone', autoComplete: 'tel' },
] as const;

const AccountSection: React.FC<{ user: User }> = ({ user }) => {
  const { t } = useTranslation();
  const id = useId();
  const { refreshUser } = useAuth();
  const { update } = useUserAccountMutations();
  const { register, handleSubmit, formState: { errors } } = useForm({
    resolver: zodResolver(accountForm),
    defaultValues: { firstName: user.firstName, lastName: user.lastName, phone: user.phone ?? '' },
  });

  return (
    <div className="card mb-4 col-lg-8">
      <div className="card-header">
        <h5 className="mb-0">{t('settings.account.title')}</h5>
      </div>
      <form
        className="card-body"
        onSubmit={handleSubmit((values) =>
          update.mutate({ id: user.id, ...values, phone: values.phone || null }, { onSuccess: refreshUser })
        )}
        noValidate
      >
        {update.isSuccess && <div className="alert alert-success" role="status">{t('settings.account.saved')}</div>}
        {update.isError && <ErrorAlert error={update.error} />}
        <div className="row">
          {FIELDS.map(({ name, autoComplete }) => (
            <div className="col-md-4 mb-3" key={name}>
              <label htmlFor={`${id}-${name}`} className="form-label">{t(`settings.account.${name}`)}</label>
              <input
                id={`${id}-${name}`}
                type={name === 'phone' ? 'tel' : 'text'}
                className={`form-control${errors[name] ? ' is-invalid' : ''}`}
                autoComplete={autoComplete}
                aria-invalid={Boolean(errors[name])}
                aria-describedby={`${id}-${name}-error`}
                {...register(name)}
              />
              <div id={`${id}-${name}-error`} className="invalid-feedback">
                {errors[name] && t(`settings.account.invalid.${name}`)}
              </div>
            </div>
          ))}
        </div>
        <button type="submit" className="btn btn-primary" disabled={update.isPending}>
          {update.isPending && <ButtonSpinner className="me-2" />}
          {t('settings.account.save')}
        </button>
      </form>
    </div>
  );
};

export default AccountSection;
