/**
 * ErasePersonModal — erases the personal data of one account, after its full
 * name is typed again, because nothing can bring the data back.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { eraseUserBody } from '@staff-scheduler/shared';
import FormModal from '../../components/FormModal';
import { useFreedDutiesText, useUserAccountMutations } from '../../hooks/useUserAccounts';
import type { UserAccount } from '../../services/userAccountService';

interface Props {
  account: UserAccount;
  onClose: () => void;
}

const ErasePersonModal: React.FC<Props> = ({ account, onClose }) => {
  const { t } = useTranslation();
  const { erase } = useUserAccountMutations();
  const freedDuties = useFreedDutiesText(account.id);
  const fullName = `${account.firstName} ${account.lastName}`.trim();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(
      eraseUserBody.refine(({ name }) => name === fullName, {
        path: ['name'],
        message: t('admin.userAccounts.erase.nameMismatch'),
      })
    ),
    defaultValues: { name: '' },
  });

  return (
    <FormModal
      title={t('admin.userAccounts.erase.title', { name: fullName })}
      submitLabel={t('admin.userAccounts.eraseData')}
      error={erase.error}
      isSaving={erase.isPending}
      onSubmit={handleSubmit(({ name }) => erase.mutate({ id: account.id, name }, { onSuccess: onClose }))}
      onClose={onClose}
    >
      <p>{t('admin.userAccounts.erase.warning')}</p>
      <p>{freedDuties}</p>
      <label htmlFor="erase-name" className="form-label">{t('admin.userAccounts.erase.name', { name: fullName })}</label>
      <input
        id="erase-name"
        autoComplete="off"
        className={`form-control${errors.name ? ' is-invalid' : ''}`}
        aria-describedby={errors.name && 'erase-name-error'}
        {...register('name')}
      />
      {errors.name && <div id="erase-name-error" className="invalid-feedback">{errors.name.message}</div>}
    </FormModal>
  );
};

export default ErasePersonModal;
