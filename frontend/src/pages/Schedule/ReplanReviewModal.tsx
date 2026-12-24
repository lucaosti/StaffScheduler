/**
 * ReplanReviewModal — what a re-plan of a published schedule would add, remove
 * and keep, with the decision to apply or reject it.
 *
 * The comparison is with the assignments of now, not of when the plan was
 * solved: that is what applying it changes.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useReplanReview, type ReplanDecision } from '../../hooks/useSchedulePage';
import type { Employee, ReplanProposal, Shift, ShiftAssignment } from '../../types';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import { formatDate, formatTime, toLocalDateString } from '../../utils/format';

interface Props {
  scheduleId: string | number;
  employees: Employee[];
  isDeciding: boolean;
  decideError: string | null;
  onDecide: (decision: ReplanDecision) => void;
  onClose: () => void;
}

type Placement = ReplanProposal['payload']['assignments'][number];

const keyOf = ({ shiftId, userId }: Placement) => `${shiftId}:${userId}`;

/** Mirrors `ReplanProposalService.apply`, which leaves completed work alone. */
const compare = (planned: Placement[], current: ShiftAssignment[]) => {
  const plannedKeys = new Set(planned.map(keyOf));
  const currentKeys = new Set(current.map(keyOf));
  return {
    added: planned.filter((p) => !currentKeys.has(keyOf(p))),
    removed: current.filter((a) => a.status !== 'completed' && !plannedKeys.has(keyOf(a))),
    kept: planned.filter((p) => currentKeys.has(keyOf(p))),
  };
};

const ReplanReviewModal: React.FC<Props> = ({
  scheduleId,
  employees,
  isDeciding,
  decideError,
  onDecide,
  onClose,
}) => {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const { data, isLoading, isError, error, refetch } = useReplanReview(scheduleId);
  const proposal = data?.proposal;

  const decide = (proposalId: number, decision: ReplanDecision['decision']) =>
    onDecide({ scheduleId, proposalId, decision, reason: reason.trim() || undefined });

  const shiftsById = new Map<number, Shift>(data?.shifts.map((s): [number, Shift] => [s.id, s]));
  const startOf = ({ shiftId }: Placement) => {
    const shift = shiftsById.get(shiftId);
    return `${toLocalDateString(shift?.date)} ${shift?.startTime}`;
  };
  const names = new Map<number, string | undefined>([
    ...(data?.assignments ?? []).map((a): [number, string | undefined] => [a.userId, a.userName]),
    ...employees.map((e): [number, string] => [Number(e.id), `${e.firstName} ${e.lastName}`]),
  ]);

  const describe = ({ shiftId, userId }: Placement) => {
    const shift = shiftsById.get(shiftId);
    return t('schedule.replan.placement', {
      name: names.get(userId) ?? `#${userId}`,
      date: formatDate(toLocalDateString(shift?.date)),
      start: formatTime(shift?.startTime),
      end: formatTime(shift?.endTime),
    });
  };

  const section = (title: string, placements: Placement[], open: boolean) => (
    <details className="mb-3" open={open}>
      <summary className="fw-semibold">{title}</summary>
      <ul className="mb-0">
        {[...placements]
          .sort((a, b) => startOf(a).localeCompare(startOf(b)))
          .map((p) => (
            <li key={keyOf(p)}>{describe(p)}</li>
          ))}
      </ul>
    </details>
  );

  const renderPlan = (plan: ReplanProposal) => {
    const { added, removed, kept } = compare(plan.payload.assignments, data?.assignments ?? []);
    return (
      <>
        <p>{t('schedule.replan.intro')}</p>
        {plan.engine === 'greedy' && <p className="text-warning-emphasis">{t('schedule.replan.greedy')}</p>}
        {section(t('schedule.replan.added', { count: added.length }), added, true)}
        {section(t('schedule.replan.removed', { count: removed.length }), removed, true)}
        {section(t('schedule.replan.kept', { count: kept.length }), kept, false)}
        <label htmlFor="replan-reason" className="form-label">{t('schedule.replan.reason')}</label>
        <textarea
          id="replan-reason"
          className="form-control"
          rows={2}
          maxLength={2000}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </>
    );
  };

  return (
    <div
      className="modal show d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby="replan-review-title"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog modal-lg modal-dialog-scrollable">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title" id="replan-review-title">
              {t('schedule.replan.title')}
            </h5>
            <button
              type="button"
              className="btn-close"
              aria-label={t('common.close')}
              disabled={isDeciding}
              onClick={onClose}
            ></button>
          </div>
          <div className="modal-body">
            {decideError && <ErrorAlert message={decideError} />}
            <QueryState isLoading={isLoading} isError={isError} error={error} onRetry={() => refetch()}>
              {proposal ? renderPlan(proposal) : <p className="mb-0">{t('schedule.replan.none')}</p>}
            </QueryState>
          </div>
          {proposal && (
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-outline-danger"
                disabled={isDeciding}
                onClick={() => decide(proposal.id, 'reject')}
              >
                {t('schedule.replan.reject')}
              </button>
              <button
                type="button"
                className="btn btn-success"
                disabled={isDeciding}
                onClick={() => decide(proposal.id, 'apply')}
              >
                {t('schedule.replan.apply')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default ReplanReviewModal;
