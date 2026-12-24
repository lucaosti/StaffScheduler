/**
 * PairingReasonModal — change why a pairing rule exists. The people and the
 * kind stay as they are: another pair or kind is another rule.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { updateEmployeePairingBody } from '@staff-scheduler/shared';
import type { Pairing } from '../../services/pairingService';
import { usePairingMutations } from '../../hooks/usePairings';
import FormModal from '../../components/FormModal';

interface Props {
  pairing: Pairing;
  onClose: () => void;
}

const PairingReasonModal: React.FC<Props> = ({ pairing, onClose }) => {
  const { t } = useTranslation();
  const { updateReason } = usePairingMutations();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<{ reason: string | null }>({
    resolver: zodResolver(updateEmployeePairingBody),
    defaultValues: { reason: pairing.reason },
  });

  return (
    <FormModal
      title={t('admin.pairings.editReason')}
      error={updateReason.error}
      isSaving={updateReason.isPending}
      onSubmit={handleSubmit(({ reason }) =>
        updateReason.mutate({ id: pairing.id, reason }, { onSuccess: onClose })
      )}
      onClose={onClose}
    >
      <label htmlFor="pairing-reason" className="form-label">{t('admin.pairings.reason')}</label>
      <textarea
        id="pairing-reason"
        className={`form-control${errors.reason ? ' is-invalid' : ''}`}
        rows={2}
        {...register('reason', { setValueAs: (value) => value || null })}
      />
      {errors.reason && <div className="invalid-feedback">{errors.reason.message}</div>}
    </FormModal>
  );
};

export default PairingReasonModal;
