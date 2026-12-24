/**
 * Where a reset or invitation link lands: choose a password, then sign in.
 *
 * The token arrives in the URL fragment. It is read once and removed from the
 * address bar, so it stays out of the history and of a shared screen.
 *
 * @author Luca Ostinelli
 */

import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { passwordResetConfirmBody } from '@staff-scheduler/shared';
import AuthCard from '../../components/Auth/AuthCard';
import ButtonSpinner from '../../components/ButtonSpinner';
import ErrorAlert from '../../components/ErrorAlert';
import PasswordField from '../../components/PasswordField';
import { useSetPassword } from '../../hooks/usePassword';
import { ApiError } from '../../services/apiUtils';

const setPasswordForm = passwordResetConfirmBody
  .extend({ confirmation: z.string() })
  .refine((values) => values.password === values.confirmation, { path: ['confirmation'] });

const SetPassword: React.FC = () => {
  const { t } = useTranslation();
  const { hash, pathname } = useLocation();
  const navigate = useNavigate();
  const [token] = useState(() => new URLSearchParams(hash.slice(1)).get('token') ?? '');
  useEffect(() => {
    navigate(pathname, { replace: true });
  }, [navigate, pathname]);

  const setPassword = useSetPassword();
  const { register, handleSubmit, formState: { errors } } = useForm({
    resolver: zodResolver(setPasswordForm),
    defaultValues: { token, password: '', confirmation: '' },
  });

  if (setPassword.isSuccess) {
    return (
      <AuthCard subtitle={t('auth.setPassword.title')}>
        <div className="alert alert-success" role="status">{t('auth.setPassword.done')}</div>
        <Link to="/login" className="btn btn-primary w-100">{t('auth.signIn')}</Link>
      </AuthCard>
    );
  }

  // The form already checked the password, so a 400 can only be about the link.
  const refused = setPassword.error instanceof ApiError && setPassword.error.status === 400;
  if (!token || refused) {
    return (
      <AuthCard subtitle={t('auth.setPassword.title')}>
        <div className="alert alert-danger" role="alert">{t('auth.setPassword.invalid')}</div>
        <Link to="/forgot-password" className="btn btn-primary w-100">{t('auth.setPassword.newLink')}</Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard subtitle={t('auth.setPassword.title')}>
      <form
        onSubmit={handleSubmit(({ password }) => setPassword.mutate({ token, password }))}
        noValidate
      >
        {setPassword.isError && <ErrorAlert error={setPassword.error} />}
        <PasswordField
          label={t('auth.setPassword.password')}
          field={register('password')}
          autoComplete="new-password"
          error={errors.password && t('credential.passwordHelp')}
          help={t('credential.passwordHelp')}
          autoFocus
        />
        <PasswordField
          label={t('auth.setPassword.confirmation')}
          field={register('confirmation')}
          autoComplete="new-password"
          error={errors.confirmation && t('auth.setPassword.mismatch')}
        />
        <button type="submit" className="btn btn-primary w-100" disabled={setPassword.isPending}>
          {setPassword.isPending && <ButtonSpinner className="me-2" />}
          {t('auth.setPassword.submit')}
        </button>
      </form>
    </AuthCard>
  );
};

export default SetPassword;
