/**
 * Who is on this shift, and who could be — the planner's half of assignments.
 *
 * WHY PEOPLE WHO DO NOT FIT ARE LISTED TOO. The server judges everyone in the
 * department by the check the assignment itself goes through. A planner
 * looking for somebody must be told why they cannot take the shift; a name
 * left out says nothing.
 *
 * WHY THE REFUSAL IS SHOWN VERBATIM. `createAssignment` rejects conflicts,
 * unavailability, missing skills, capacity and policy violations, each with
 * its own message naming what is wrong. Those messages are the only place in
 * the product where the scheduling rules are explained to a person, and
 * replacing them with "failed" would throw that away — the picker disables who
 * does not fit, but a rule can still fire between opening it and clicking.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import QueryState from '../../components/QueryState';
import {
  useAssignmentsQuery,
  useAvailableEmployeesQuery,
  useAssignmentMutations,
} from '../../hooks/useAssignments';
import type { ShiftAssignment } from '../../types';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { todayIso } from '../../utils/format';

interface Props {
  shiftId: number;
  /** Hides the controls for a caller who may only look. */
  canManage: boolean;
}

const ShiftAssignmentPanel: React.FC<Props> = ({ shiftId, canManage }) => {
  const { t } = useTranslation();
  const { message, run: act } = useActionFeedback();
  const [picking, setPicking] = useState(false);

  const assigned = useAssignmentsQuery({ shiftId });
  const unskilled = useAssignmentsQuery({ shiftId, startDate: todayIso(), lacksSkill: 'true' });
  // Only asked for while the picker is open: the answer is worthless to
  // someone who is not choosing.
  const available = useAvailableEmployeesQuery(picking ? shiftId : null);
  const { create, remove, confirm } = useAssignmentMutations();


  const nameOf = (person: { firstName?: string; lastName?: string; email?: string }): string =>
    [person.firstName, person.lastName].filter(Boolean).join(' ') || person.email || t('shiftAssignmentPanel.unnamed');

  return (
    <div>
      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      <QueryState
        isLoading={assigned.isLoading}
        isError={assigned.isError}
        error={assigned.error}
        onRetry={assigned.refetch}
        isEmpty={(assigned.data?.length ?? 0) === 0}
        loadingMessage={t('shiftAssignmentPanel.loading')}
        empty={<p className="text-muted">{t('shiftAssignmentPanel.nobodyAssigned')}</p>}
      >
        <ul className="list-group mb-3">
          {(assigned.data ?? []).map((assignment: ShiftAssignment) => (
            <li
              key={String(assignment.id)}
              className="list-group-item d-flex justify-content-between align-items-center"
            >
              <span>
                {assignment.userName ?? t('shiftAssignmentPanel.userFallback', { id: assignment.userId })}{' '}
                <span className="badge bg-light text-dark">{t(`assignments.status.${assignment.status}`, assignment.status)}</span>
                {unskilled.data?.some((a) => a.id === assignment.id) && (
                  <span className="badge bg-danger ms-1">{t('shiftAssignmentPanel.lacksSkill')}</span>
                )}
              </span>
              {canManage && (
                <span className="d-flex gap-2">
                  {assignment.status === 'pending' && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-success"
                      onClick={() => act(confirm.mutateAsync(Number(assignment.id)))}
                      disabled={confirm.isPending}
                    >
                      {t('shiftAssignmentPanel.confirm')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger"
                    onClick={() => act(remove.mutateAsync(Number(assignment.id)))}
                    disabled={remove.isPending}
                  >
                    {t('shiftAssignmentPanel.remove')}
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      </QueryState>

      {canManage && !picking && (
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setPicking(true)}>
          {t('shiftAssignmentPanel.assignSomeone')}
        </button>
      )}

      {canManage && picking && (
        <QueryState
          isLoading={available.isLoading}
          isError={available.isError}
          error={available.error}
          onRetry={available.refetch}
          isEmpty={(available.data?.length ?? 0) === 0}
          loadingMessage={t('shiftAssignmentPanel.findingAvailable')}
          empty={
            <p className="text-muted">
              {t('shiftAssignmentPanel.nobodyAvailable')}
            </p>
          }
        >
          <ul className="list-group">
            {(available.data ?? []).map((person) => (
              <li
                key={person.userId}
                className="list-group-item d-flex justify-content-between align-items-center"
              >
                <span>
                  {nameOf(person)}
                  {person.unavailableReason && (
                    <span id={`unavailable-${person.userId}`} className="d-block small text-muted">
                      {person.unavailableReason}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary"
                  onClick={() =>
                    act(create.mutateAsync({ shiftId, userId: person.userId }).then(() => setPicking(false)))
                  }
                  disabled={create.isPending || person.unavailableReason !== null}
                  aria-describedby={person.unavailableReason ? `unavailable-${person.userId}` : undefined}
                >
                  {t('shiftAssignmentPanel.assign')}
                </button>
              </li>
            ))}
          </ul>
        </QueryState>
      )}
    </div>
  );
};

export default ShiftAssignmentPanel;
