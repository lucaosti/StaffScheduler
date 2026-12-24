/**
 * On call — when I am on call, and who is on call.
 *
 * WHY BEING ON CALL IS NOT PRESENTED AS A SHIFT. A period is HELD, not worked:
 * the person is available, not at work, and the hours are not hours worked.
 * Showing it in the same shape as a shift would invite exactly that reading —
 * which is also why it is a separate source on the timeline rather than more
 * bars of the same colour.
 *
 * WHY THE STAFFING COUNT IS ON EVERY ROW. A period declares how many people it
 * needs, and the only question anyone asks of an on-call rota is whether it is
 * covered. A count someone has to open a period to see is a count nobody
 * checks.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import PersonOptions from '../../components/PersonOptions';
import QueryState from '../../components/QueryState';
import {
  useMyOnCallQuery,
  useOnCallPeriodsQuery,
  usePeriodAssignmentsQuery,
  useOnCallMutations,
} from '../../hooks/useOnCall';
import { usePeopleQuery } from '../../hooks/useEmployees';
import ErrorAlert from '../../components/ErrorAlert';
import type { OnCallPeriod } from '../../services/onCallService';
import { formatTime, todayIso } from '../../utils/format';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import OnCallPeriodModal from './OnCallPeriodModal';

/** The shared formatter, with the dash these tables use for an absent time. */
const shiftTime = (value?: string): string => formatTime(value) || '—';



const OnCall: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { message, run: act } = useActionFeedback();
  const canRead = can(user, 'schedule.read');
  const canManage = can(user, 'oncall.manage');

  const [from, setFrom] = useState(todayIso());
  const [to, setTo] = useState(todayIso(30));
  const [openPeriodId, setOpenPeriodId] = useState<number | null>(null);
  const [editing, setEditing] = useState<OnCallPeriod | 'new' | null>(null);
  const [assignUserId, setAssignUserId] = useState('');

  const mine = useMyOnCallQuery({ start: from, end: to });
  // Gated on the permission rather than fetched and hidden: the rota is a
  // statement about where named colleagues have to be reachable.
  const periods = useOnCallPeriodsQuery({ start: from, end: to }, canRead);
  const openPeriod = periods.data?.find((p) => p.id === openPeriodId);
  const assignments = usePeriodAssignmentsQuery(openPeriod?.id ?? null);
  // A numeric id field would be unusable. Anyone holding `oncall.manage` also
  // holds `employee.read` in the default roles, so the real list is available
  // — and it is only asked for while a period is open and the caller can
  // actually add someone to it.
  const employees = usePeopleQuery({ enabled: canManage && openPeriod !== undefined });
  const { remove, assign, unassign } = useOnCallMutations();


  /** Widens the range to the period just saved, which would otherwise seem to be missing. */
  const showSaved = (date: string) => {
    setEditing(null);
    if (from && date < from) setFrom(date);
    if (to && date > to) setTo(date);
  };

  const coverage = (p: OnCallPeriod) => {
    const short = p.assignedCount < p.minStaff;
    return (
      <span className={short ? 'text-danger' : 'text-success'}>
        {p.assignedCount}/{p.minStaff}
        {short ? ` — ${t('onCall.short')}` : ''}
      </span>
    );
  };

  return (
    <div className="container-fluid py-3 oncall-page">
      <h1 className="h4 mb-3">{t('onCall.title')}</h1>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      <div className="row g-2 align-items-end mb-3">
        <div className="col-auto">
          <label className="form-label" htmlFor="oncall-from">{t('onCall.from')}</label>
          <input
            id="oncall-from"
            type="date"
            className="form-control"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div className="col-auto">
          <label className="form-label" htmlFor="oncall-to">{t('onCall.to')}</label>
          <input
            id="oncall-to"
            type="date"
            className="form-control"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
      </div>

      <h2 className="h6">{t('onCall.whenIAmOnCall')}</h2>
      <QueryState
        isLoading={mine.isLoading}
        isError={mine.isError}
        error={mine.error}
        onRetry={mine.refetch}
        isEmpty={(mine.data?.length ?? 0) === 0}
        loadingMessage={t('onCall.loadingMine')}
        empty={<p className="text-muted">{t('onCall.emptyMine')}</p>}
      >
        <ul className="list-group mb-4">
          {(mine.data ?? []).map((p) => (
            <li key={p.id} className="list-group-item">
              {p.date} {t('common.timeRange', { start: shiftTime(p.startTime), end: shiftTime(p.endTime) })}
              {p.departmentName ? t('onCall.departmentSuffix', { department: p.departmentName }) : ''}
            </li>
          ))}
        </ul>
      </QueryState>

      {canRead && (
        <>
          <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
            <h2 className="h6 mb-0">{t('onCall.periodsTitle')}</h2>
            {canManage && (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>
                {t('onCall.newPeriod')}
              </button>
            )}
          </div>
          <QueryState
            isLoading={periods.isLoading}
            isError={periods.isError}
            error={periods.error}
            onRetry={periods.refetch}
            isEmpty={(periods.data?.length ?? 0) === 0}
            loadingMessage={t('onCall.loadingPeriods')}
            empty={<p className="text-muted">{t('onCall.emptyPeriods')}</p>}
          >
            <div className="table-responsive">
              <table className="table table-sm align-middle">
                <thead>
                  <tr>
                    <th>{t('onCall.columns.date')}</th>
                    <th>{t('onCall.columns.hours')}</th>
                    <th>{t('onCall.columns.department')}</th>
                    <th>{t('onCall.columns.covered')}</th>
                    <th>{t('onCall.columns.status')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(periods.data ?? []).map((p) => (
                    <tr key={p.id}>
                      <td>{p.date}</td>
                      <td>
                        {t('common.timeRange', { start: shiftTime(p.startTime), end: shiftTime(p.endTime) })}
                      </td>
                      <td>{p.departmentName ?? p.departmentId}</td>
                      <td>{coverage(p)}</td>
                      <td>{p.status}</td>
                      <td className="text-end">
                        <div className="d-flex flex-wrap justify-content-end gap-2">
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-secondary"
                            onClick={() => setOpenPeriodId(openPeriodId === p.id ? null : p.id)}
                          >
                            {t('onCall.who')}
                          </button>
                          {canManage && (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-primary"
                                onClick={() => setEditing(p)}
                              >
                                {t('common.edit')}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-danger"
                                onClick={() => act(remove.mutateAsync(p.id))}
                                disabled={remove.isPending}
                              >
                                {t('common.delete')}
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </QueryState>
        </>
      )}

      {openPeriod && (
        <div className="card">
          <div className="card-header">
            {t('onCall.whoIsOnCall', {
              date: openPeriod.date,
              start: shiftTime(openPeriod.startTime),
              end: shiftTime(openPeriod.endTime),
            })}
          </div>
          <div className="card-body">
            <QueryState
              isLoading={assignments.isLoading}
              isError={assignments.isError}
              error={assignments.error}
              onRetry={assignments.refetch}
              isEmpty={(assignments.data?.length ?? 0) === 0}
              loadingMessage={t('common.loading')}
              empty={<p className="text-muted">{t('onCall.emptyAssignments')}</p>}
            >
              <ul className="list-group mb-3">
                {(assignments.data ?? []).map((a) => (
                  <li
                    key={a.id}
                    className="list-group-item d-flex flex-wrap justify-content-between align-items-center gap-2"
                  >
                    <span>{a.userName}</span>
                    {canManage && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        onClick={() =>
                          act(unassign.mutateAsync({ id: openPeriod.id, userId: a.userId }))
                        }
                        disabled={unassign.isPending}
                      >
                        {t('onCall.remove')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </QueryState>

            {employees.isError && <ErrorAlert error={employees.error} onRetry={employees.refetch} />}
            {canManage && (
              <form
                className="row g-2 align-items-end"
                onSubmit={(e) => {
                  e.preventDefault();
                  act(
                    assign
                      .mutateAsync({ id: openPeriod.id, userId: Number(assignUserId) })
                      .then(() => setAssignUserId(''))
                  );
                }}
              >
                <div className="col-md-4">
                  <label className="form-label" htmlFor="oncall-user">{t('onCall.person')}</label>
                  <select
                    id="oncall-user"
                    className="form-select"
                    value={assignUserId}
                    onChange={(e) => setAssignUserId(e.target.value)}
                    required
                  >
                    <option value="">{t('onCall.chooseSomeone')}</option>
                    <PersonOptions people={employees.data ?? []} />
                  </select>
                </div>
                <div className="col-auto">
                  <button type="submit" className="btn btn-primary" disabled={assign.isPending}>
                    {t('onCall.addToRota')}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {editing && (
        <OnCallPeriodModal
          period={editing === 'new' ? undefined : editing}
          onSaved={showSaved}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
};

export default OnCall;
