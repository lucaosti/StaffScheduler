/**
 * PairingModal — add a pairing rule between two people.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createEmployeePairingBody } from '@staff-scheduler/shared';
import type { CreatePairingBody } from '../../services/pairingService';
import { usePairingMutations } from '../../hooks/usePairings';
import { usePeopleQuery } from '../../hooks/useEmployees';
import ErrorAlert from '../../components/ErrorAlert';
import FormModal from '../../components/FormModal';
import PersonOptions from '../../components/PersonOptions';

export const PAIRING_KINDS = ['apart', 'requires'] as const;

const toId = (value: string | number | undefined) => (value ? Number(value) : undefined);

const PairingModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useTranslation();
  const people = usePeopleQuery();
  const { create } = usePairingMutations();
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<CreatePairingBody>({ resolver: zodResolver(createEmployeePairingBody) });
  const firstPerson = watch('userId');

  const personSelect = (field: 'userId' | 'otherUserId', exclude?: number) => (
    <div className="mb-3">
      <label htmlFor={`pairing-${field}`} className="form-label">{t(`admin.pairings.${field}`)}</label>
      <select
        id={`pairing-${field}`}
        className={`form-select${errors[field] ? ' is-invalid' : ''}`}
        {...register(field, { setValueAs: toId })}
      >
        <option value="">{t('departments.choosePerson')}</option>
        <PersonOptions people={(people.data ?? []).filter((p) => Number(p.id) !== exclude)} />
      </select>
      {errors[field] && <div className="invalid-feedback">{t('departments.choosePerson')}</div>}
    </div>
  );

  return (
    <FormModal
      title={t('admin.pairings.add')}
      error={create.error}
      isSaving={create.isPending}
      onSubmit={handleSubmit((values) => create.mutate(values, { onSuccess: onClose }))}
      onClose={onClose}
    >
      {people.isError && <ErrorAlert error={people.error} />}
      {personSelect('userId')}
      <fieldset className="mb-3">
        <legend className="form-label fs-6">{t('admin.pairings.rule')}</legend>
        {PAIRING_KINDS.map((kind) => (
          <div className="form-check" key={kind}>
            <input
              id={`pairing-${kind}`}
              type="radio"
              value={kind}
              className="form-check-input"
              aria-describedby={`pairing-${kind}-help`}
              {...register('kind')}
            />
            <label htmlFor={`pairing-${kind}`} className="form-check-label">{t(`admin.pairings.kind.${kind}`)}</label>
            <div id={`pairing-${kind}-help`} className="form-text">{t(`admin.pairings.help.${kind}`)}</div>
          </div>
        ))}
        {errors.kind && <div className="text-danger small">{t('admin.pairings.chooseRule')}</div>}
      </fieldset>
      {personSelect('otherUserId', toId(firstPerson))}
      <div className="mb-3">
        <label htmlFor="pairing-reason" className="form-label">{t('admin.pairings.reason')}</label>
        <textarea
          id="pairing-reason"
          className={`form-control${errors.reason ? ' is-invalid' : ''}`}
          rows={2}
          {...register('reason', { setValueAs: (value) => value || null })}
        />
        {errors.reason && <div className="invalid-feedback">{errors.reason.message}</div>}
      </div>
    </FormModal>
  );
};

export default PairingModal;
