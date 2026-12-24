/**
 * Changing one's own password, which takes the current one and signs every
 * other device out.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { passwordChangeBody } from '@staff-scheduler/shared';
import ButtonSpinner from '../../components/ButtonSpinner';
import ErrorAlert from '../../components/ErrorAlert';
import PasswordField from '../../components/PasswordField';
import { useChangePassword } from '../../hooks/usePassword';

const changePasswordForm = passwordChangeBody
  .extend({ confirmation: z.string() })
  .refine((values) => values.newPassword === values.confirmation, { path: ['confirmation'] });

const ChangePasswordSection: React.FC = () => {
  const { t } = useTranslation();
  const change = useChangePassword();
  const { register, handleSubmit, reset, formState: { errors } } = useForm({
    resolver: zodResolver(changePasswordForm),
    defaultValues: { currentPassword: '', newPassword: '', confirmation: '' },
  });

  return (
    <section className="mb-4 col-lg-6">
      <h2 className="h5">{t('settings.password.title')}</h2>
      <p className="text-muted">{t('settings.password.help')}</p>
      {change.isSuccess && <div className="alert alert-success" role="status">{t('settings.password.done')}</div>}
      {change.isError && <ErrorAlert error={change.error} />}
      <form
        onSubmit={handleSubmit(({ currentPassword, newPassword }) =>
          change.mutate({ currentPassword, newPassword }, { onSuccess: () => reset() })
        )}
        noValidate
      >
        <PasswordField
          label={t('settings.password.current')}
          field={register('currentPassword')}
          autoComplete="current-password"
          error={errors.currentPassword && t('settings.password.currentRequired')}
        />
        <PasswordField
          label={t('auth.setPassword.password')}
          field={register('newPassword')}
          autoComplete="new-password"
          error={errors.newPassword && t('credential.passwordHelp')}
          help={t('credential.passwordHelp')}
        />
        <PasswordField
          label={t('auth.setPassword.confirmation')}
          field={register('confirmation')}
          autoComplete="new-password"
          error={errors.confirmation && t('auth.setPassword.mismatch')}
        />
        <button type="submit" className="btn btn-primary" disabled={change.isPending}>
          {change.isPending && <ButtonSpinner className="me-2" />}
          {t('settings.password.submit')}
        </button>
      </form>
    </section>
  );
};

export default ChangePasswordSection;
