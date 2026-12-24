/**
 * SsoProviderModal — add an identity provider, or edit the one given.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { updateSsoProviderBody } from '@staff-scheduler/shared';
import FormModal from '../../components/FormModal';
import { useAuth } from '../../contexts/AuthContext';
import { useRolesAndPermissionsQuery } from '../../hooks/useRbac';
import { useSaveSsoProvider } from '../../hooks/useSsoProviders';
import type { SsoProvider, UpdateSsoProviderInput } from '../../services/ssoProviderService';
import { can } from '../../utils/permissions';

interface Props {
  provider?: SsoProvider;
  onClose: () => void;
}

const TEXT_FIELDS = ['name', 'issuer', 'clientId', 'authorizationUrl', 'tokenUrl', 'jwksUrl'] as const;

const SsoProviderModal: React.FC<Props> = ({ provider, onClose }) => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const roles = useRolesAndPermissionsQuery(can(user, 'role.manage')).data?.roles ?? [];
  const save = useSaveSsoProvider(provider?.id);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<UpdateSsoProviderInput>({
    resolver: zodResolver(updateSsoProviderBody),
    defaultValues: {
      name: provider?.name ?? '',
      issuer: provider?.issuer ?? '',
      clientId: provider?.clientId ?? '',
      clientSecret: '',
      authorizationUrl: provider?.authorizationUrl ?? '',
      tokenUrl: provider?.tokenUrl ?? '',
      jwksUrl: provider?.jwksUrl ?? '',
      isActive: provider?.isActive ?? true,
      jitProvisioningEnabled: provider?.jitProvisioningEnabled ?? false,
      trustsEmails: provider?.trustsEmails ?? false,
      defaultRoleId: provider?.defaultRoleId ?? null,
    },
  });

  return (
    <FormModal
      title={provider ? t('sso.editOf', { name: provider.name }) : t('sso.addTitle')}
      error={save.error}
      isSaving={save.isPending}
      onSubmit={handleSubmit((values) => save.mutate(values, { onSuccess: onClose }))}
      onClose={onClose}
    >
      {TEXT_FIELDS.map((name) => (
        <div className="mb-3" key={name}>
          <label htmlFor={`sso-${name}`} className="form-label">{t(`sso.field.${name}`)}</label>
          <input
            id={`sso-${name}`}
            className={`form-control${errors[name] ? ' is-invalid' : ''}`}
            {...register(name)}
          />
          {errors[name] && <div className="invalid-feedback">{errors[name]?.message}</div>}
          {(name === 'name' || name === 'issuer') && <div className="form-text">{t(`sso.help.${name}`)}</div>}
        </div>
      ))}

      <div className="mb-3">
        <label htmlFor="sso-clientSecret" className="form-label">{t('sso.field.clientSecret')}</label>
        <input
          id="sso-clientSecret"
          type="password"
          autoComplete="new-password"
          className={`form-control${errors.clientSecret ? ' is-invalid' : ''}`}
          {...register('clientSecret', { setValueAs: (value: string) => (provider ? value || undefined : value) })}
        />
        {errors.clientSecret && <div className="invalid-feedback">{errors.clientSecret.message}</div>}
        {provider?.hasClientSecret && (
          <div className="form-text">{t('sso.secretKept')}</div>
        )}
      </div>

      {provider && (
        <div className="form-check mb-3">
          <input id="sso-isActive" type="checkbox" className="form-check-input" {...register('isActive')} />
          <label className="form-check-label" htmlFor="sso-isActive">{t('sso.isActive')}</label>
        </div>
      )}

      <div className="form-check mb-3">
        <input
          id="sso-jitProvisioningEnabled"
          type="checkbox"
          className="form-check-input"
          {...register('jitProvisioningEnabled')}
        />
        <label className="form-check-label" htmlFor="sso-jitProvisioningEnabled">
          {t('sso.createAccounts')}
        </label>
        <div className="form-text">{t('sso.createAccountsHelp')}</div>
      </div>

      {roles.length > 0 && (
        <div className="mb-3">
          <label htmlFor="sso-defaultRoleId" className="form-label">{t('sso.defaultRole')}</label>
          <select
            id="sso-defaultRoleId"
            className="form-select"
            {...register('defaultRoleId', { setValueAs: (value: string | number | null) => (value ? Number(value) : null) })}
          >
            <option value="">{t('sso.noRole')}</option>
            {roles.map((role) => (
              <option key={role.id} value={role.id}>{role.name}</option>
            ))}
          </select>
          <div className="form-text">{t('sso.defaultRoleHelp')}</div>
        </div>
      )}

      <div className="form-check">
        <input id="sso-trustsEmails" type="checkbox" className="form-check-input" {...register('trustsEmails')} />
        <label className="form-check-label" htmlFor="sso-trustsEmails">
          {t('sso.trustsEmails')}
        </label>
        <div className="form-text">{t('sso.trustsEmailsHelp')}</div>
      </div>
    </FormModal>
  );
};

export default SsoProviderModal;
