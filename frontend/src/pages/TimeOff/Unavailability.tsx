/**
 * The days a person declares they cannot work. They need no approval, because a
 * day with a shift on it is refused: that one goes through a time-off request.
 * Whoever approves time off for them sees the days too and can remove them.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { createUnavailabilityBody } from '@staff-scheduler/shared';
import FormModal from '../../components/FormModal';
import QueryState from '../../components/QueryState';
import { useAuth } from '../../contexts/AuthContext';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { useUnavailabilityMutations, useUnavailabilityQuery } from '../../hooks/useTimeOff';
import { todayIso } from '../../utils/format';

type DeclareValues = z.infer<typeof createUnavailabilityBody>;

const DeclareModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useTranslation();
  const { declare } = useUnavailabilityMutations();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<DeclareValues>({
    resolver: zodResolver(createUnavailabilityBody),
    defaultValues: { startDate: todayIso(), endDate: todayIso() },
  });
  const day = (name: 'startDate' | 'endDate', label: string) => (
    <div className="col-md-6 mb-3">
      <label className="form-label" htmlFor={`unavailable-${name}`}>{label}</label>
      <input
        id={`unavailable-${name}`}
        type="date"
        className={`form-control${errors[name] ? ' is-invalid' : ''}`}
        {...register(name)}
      />
      {errors[name] && <div className="invalid-feedback">{errors[name].message}</div>}
    </div>
  );

  return (
    <FormModal
      title={t('timeOff.unavailability.declare')}
      error={declare.error}
      isSaving={declare.isPending}
      onSubmit={handleSubmit((values) => declare.mutate(values, { onSuccess: onClose }))}
      onClose={onClose}
    >
      <div className="row">
        {day('startDate', t('timeOff.from'))}
        {day('endDate', t('timeOff.to'))}
      </div>
      <label className="form-label" htmlFor="unavailable-reason">{t('timeOff.reasonOptional')}</label>
      <input
        id="unavailable-reason"
        className="form-control"
        {...register('reason', { setValueAs: (value?: string) => value || undefined })}
      />
    </FormModal>
  );
};

/** The caller's own days, or with `team` those of the people they approve time off for. */
const Unavailability: React.FC<{ team?: boolean }> = ({ team = false }) => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { message, run: act } = useActionFeedback();
  const [declaring, setDeclaring] = useState(false);
  const declared = useUnavailabilityQuery();
  const { remove } = useUnavailabilityMutations();
  const shown = (declared.data ?? []).filter((days) => (days.userId === Number(user?.id)) !== team);

  return (
    <section className="mb-4">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2">
        <h2 className="h6 mb-0">{t(team ? 'timeOff.unavailability.teamTitle' : 'timeOff.unavailability.title')}</h2>
        {!team && (
          <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => setDeclaring(true)}>
            {t('timeOff.unavailability.declare')}
          </button>
        )}
      </div>
      <p className="text-muted small">
        {t(team ? 'timeOff.unavailability.teamDescription' : 'timeOff.unavailability.description')}
      </p>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      <QueryState
        isLoading={declared.isLoading}
        isError={declared.isError}
        error={declared.error}
        onRetry={declared.refetch}
        isEmpty={shown.length === 0}
        empty={
          <p className="text-muted">{t(team ? 'timeOff.unavailability.teamEmpty' : 'timeOff.unavailability.empty')}</p>
        }
      >
        <ul className="list-group">
          {shown.map((days) => (
            <li key={days.id} className="list-group-item d-flex justify-content-between align-items-center">
              <span>
                {team && <strong className="me-2">{days.userName}</strong>}
                {days.startDate === days.endDate
                  ? days.startDate
                  : t('timeOff.periodRange', { start: days.startDate, end: days.endDate })}
                {days.reason && <span className="text-muted ms-2">{days.reason}</span>}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => act(remove.mutateAsync(days.id))}
                disabled={remove.isPending}
              >
                {t(team ? 'timeOff.unavailability.teamRemove' : 'timeOff.unavailability.remove')}
              </button>
            </li>
          ))}
        </ul>
      </QueryState>

      {declaring && <DeclareModal onClose={() => setDeclaring(false)} />}
    </section>
  );
};

export default Unavailability;
