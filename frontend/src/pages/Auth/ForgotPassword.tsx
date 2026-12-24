/**
 * Asks for a password-reset link.
 *
 * The confirmation is the same for every address: saying more would tell a
 * stranger who has an account here.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { passwordResetRequestBody } from '@staff-scheduler/shared';
import AuthCard from '../../components/Auth/AuthCard';
import ButtonSpinner from '../../components/ButtonSpinner';
import ErrorAlert from '../../components/ErrorAlert';
import { usePasswordResetAvailable, useRequestPasswordReset } from '../../hooks/usePasswordReset';

const ForgotPassword: React.FC = () => {
  const { t } = useTranslation();
  const available = usePasswordResetAvailable();
  const request = useRequestPasswordReset();
  const { register, handleSubmit, formState: { errors } } = useForm({
    resolver: zodResolver(passwordResetRequestBody),
    defaultValues: { email: '' },
  });

  return (
    <AuthCard subtitle={t('auth.forgot.title')}>
      {available === false ? (
        <div className="alert alert-warning" role="status">{t('auth.forgot.unavailable')}</div>
      ) : request.isSuccess ? (
        <div className="alert alert-success" role="status">{t('auth.forgot.sent')}</div>
      ) : (
        <form onSubmit={handleSubmit((values) => request.mutate(values))} noValidate>
          {request.isError && <ErrorAlert error={request.error} />}
          <div className="mb-4">
            <label htmlFor="email" className="form-label">{t('auth.email')}</label>
            <input
              id="email"
              type="email"
              className={`form-control${errors.email ? ' is-invalid' : ''}`}
              autoComplete="username"
              autoFocus
              aria-invalid={Boolean(errors.email)}
              aria-describedby="email-error"
              {...register('email')}
            />
            <div id="email-error" className="invalid-feedback">{errors.email && t('auth.forgot.invalidEmail')}</div>
          </div>
          <button type="submit" className="btn btn-primary w-100" disabled={request.isPending}>
            {request.isPending && <ButtonSpinner className="me-2" />}
            {t('auth.forgot.submit')}
          </button>
        </form>
      )}
      <div className="text-center mt-3">
        <Link to="/login">{t('auth.backToSignIn')}</Link>
      </div>
    </AuthCard>
  );
};

export default ForgotPassword;
