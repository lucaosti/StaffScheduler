/**
 * The shifts of the person's departments that still need people, for them to
 * take. The list leaves out what they cannot work; it may have changed when they
 * take one, so a refusal is shown as it comes.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import QueryState from '../../components/QueryState';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { useOpenShiftsQuery, useTakeShift } from '../../hooks/useAssignments';
import { formatTime } from '../../utils/format';

const OpenShifts: React.FC = () => {
  const { t } = useTranslation();
  const { message, run: act } = useActionFeedback();
  const open = useOpenShiftsQuery();
  const take = useTakeShift();

  return (
    <section className="mt-4">
      <h2 className="h6">{t('myAssignments.open.title')}</h2>
      <p className="text-muted small">{t('myAssignments.open.description')}</p>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      <QueryState
        isLoading={open.isLoading}
        isError={open.isError}
        error={open.error}
        onRetry={open.refetch}
        isEmpty={(open.data?.shifts.length ?? 0) === 0}
        empty={<p className="text-muted">{t('myAssignments.open.empty')}</p>}
      >
        <ul className="list-group">
          {(open.data?.shifts ?? []).map((shift) => (
            <li key={shift.id} className="list-group-item d-flex justify-content-between align-items-center">
              <span>
                {shift.date}{' '}
                {t('common.timeRange', { start: formatTime(shift.startTime), end: formatTime(shift.endTime) })}{' '}
                {shift.departmentName}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-outline-primary"
                onClick={() => act(take.mutateAsync(shift.id))}
                disabled={take.isPending}
              >
                {t('myAssignments.open.take')}
              </button>
            </li>
          ))}
        </ul>
      </QueryState>
      {open.data?.truncated && <p className="text-muted small mt-2">{t('myAssignments.open.truncated')}</p>}
    </section>
  );
};

export default OpenShifts;
