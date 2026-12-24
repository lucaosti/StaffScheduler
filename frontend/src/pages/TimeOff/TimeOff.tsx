/**
 * Time off — requesting leave, and deciding other people's requests.
 *
 * WHY BOTH ON ONE PAGE. A manager is also a person who takes leave, and
 * splitting the two would mean they visit one screen to ask and another to
 * answer. The queue is simply absent for someone without `timeoff.approve`,
 * so the page is the whole feature for them rather than a stripped version of
 * a manager's page. The same person can name someone else in the form, which
 * records that absence (a sick call) instead of requesting one.
 *
 * WHY "REFLECTED IN THE SCHEDULE" IS SHOWN. An approved request is not yet
 * time off: approval writes an unavailability row, and only a schedule
 * generated afterwards actually leaves the person free. `unavailabilityId` is
 * the server's record of that having happened, and showing it is the
 * difference between "approved" and "you are actually off" — the one thing
 * someone reading this page most needs to be sure of before making plans.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useAuth } from '../../contexts/AuthContext';
import PersonOptions from '../../components/PersonOptions';
import QueryState from '../../components/QueryState';
import { usePeopleQuery } from '../../hooks/useEmployees';
import { useTimeOffQuery, useTimeOffMutations } from '../../hooks/useTimeOff';
import type { TimeOffRequest } from '../../types';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { todayIso } from '../../utils/format';
import ExportCsvLink from '../../components/ExportCsvLink';

const STATUS_BADGE: Record<string, string> = {
  pending: 'bg-warning text-dark',
  approved: 'bg-success',
  rejected: 'bg-danger',
  cancelled: 'bg-secondary',
};

const TYPES = ['vacation', 'sick', 'personal', 'other'] as const;

const describeShift = (s: NonNullable<TimeOffRequest['uncoveredShifts']>[number]): string =>
  `${s.date} ${s.startTime.slice(0, 5)}–${s.endTime.slice(0, 5)} ${s.departmentName}`;

const TimeOff: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { message, run: act } = useActionFeedback();
  const canApprove = (user?.permissions ?? []).includes('timeoff.approve');
  const canRecord = canApprove && (user?.permissions ?? []).includes('employee.read');

  const [personId, setPersonId] = useState('');
  const [startDate, setStartDate] = useState(todayIso());
  const [endDate, setEndDate] = useState(todayIso());
  const [type, setType] = useState<(typeof TYPES)[number]>('vacation');
  const [reason, setReason] = useState('');
  /** The absence this visit approved or recorded last, with the shifts it left open. */
  const [approved, setApproved] = useState<TimeOffRequest | null>(null);

  const people = usePeopleQuery({ enabled: canRecord });
  const mine = useTimeOffQuery(user?.id ? { userId: Number(user.id) } : {});
  // Only asked for by someone who can act on it: a queue nobody may decide is
  // a list of other people's private business.
  const queue = useTimeOffQuery({ status: 'pending' }, canApprove);
  const { request, approve, reject, cancel } = useTimeOffMutations();

  /** Opens the staffing of a shift on the shifts page. */
  const staffingPath = (shiftId: number) => `/shifts?staff=${shiftId}`;

  const showApproved = ({ data }: { data?: TimeOffRequest }) =>
    setApproved(data?.status === 'approved' ? data : null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const userId = personId ? Number(personId) : undefined;
    await act(
      request.mutateAsync({ userId, startDate, endDate, type, reason: reason || undefined }).then((response) => {
        setPersonId('');
        setReason('');
        showApproved(response);
      })
    );
  };

  const period = (r: TimeOffRequest): string =>
    r.startDate === r.endDate ? r.startDate : t('timeOff.periodRange', { start: r.startDate, end: r.endDate });

  return (
    <div className="container-fluid py-3 timeoff-page">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <h1 className="h4 mb-0">{t('timeOff.title')}</h1>
        <ExportCsvLink path="/time-off/export" disabled={(mine.data?.length ?? 0) === 0} />
      </div>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      {approved && (
        <div className="alert alert-info" role="status">
          {t('timeOff.absenceApproved', { period: period(approved) })}
          {!!approved.uncoveredShifts?.length && (
            <>
              {' '}
              {t('timeOff.toCover')}
              <ul className="mb-0">
                {approved.uncoveredShifts.map((s) => (
                  <li key={s.shiftId}>
                    <Link to={staffingPath(s.shiftId)}>
                      {describeShift(s)}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      <form className="row g-2 align-items-end mb-4" onSubmit={submit}>
        {canRecord && (
          <div className="col-auto">
            <label className="form-label" htmlFor="timeoff-person">{t('timeOff.person')}</label>
            <select
              id="timeoff-person"
              className="form-select"
              value={personId}
              onChange={(e) => setPersonId(e.target.value)}
            >
              <option value="">{t('timeOff.myself')}</option>
              <PersonOptions people={(people.data ?? []).filter((p) => Number(p.id) !== Number(user?.id))} />
            </select>
          </div>
        )}
        <div className="col-auto">
          <label className="form-label" htmlFor="timeoff-from">{t('timeOff.from')}</label>
          <input
            id="timeoff-from"
            type="date"
            className="form-control"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            required
          />
        </div>
        <div className="col-auto">
          <label className="form-label" htmlFor="timeoff-to">{t('timeOff.to')}</label>
          <input
            id="timeoff-to"
            type="date"
            className="form-control"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            required
          />
        </div>
        <div className="col-auto">
          <label className="form-label" htmlFor="timeoff-type">{t('timeOff.type')}</label>
          <select
            id="timeoff-type"
            className="form-select"
            value={type}
            onChange={(e) => setType(e.target.value as (typeof TYPES)[number])}
          >
            {TYPES.map((ty) => (
              <option key={ty} value={ty}>{t(`timeOff.types.${ty}`)}</option>
            ))}
          </select>
        </div>
        <div className="col-md-4">
          <label className="form-label" htmlFor="timeoff-reason">{t('timeOff.reasonOptional')}</label>
          <input
            id="timeoff-reason"
            className="form-control"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <div className="col-auto">
          <button type="submit" className="btn btn-primary" disabled={request.isPending}>
            {personId ? t('timeOff.recordAbsence') : t('timeOff.request')}
          </button>
        </div>
      </form>

      <h2 className="h6">{t('timeOff.myRequests')}</h2>
      <QueryState
        isLoading={mine.isLoading}
        isError={mine.isError}
        error={mine.error}
        onRetry={mine.refetch}
        isEmpty={(mine.data?.length ?? 0) === 0}
        loadingMessage={t('timeOff.loadingMine')}
        empty={<p className="text-muted">{t('timeOff.emptyMine')}</p>}
      >
        <div className="table-responsive">
          <table className="table table-sm align-middle mb-4">
            <thead>
              <tr>
                <th>{t('timeOff.columns.period')}</th>
                <th>{t('timeOff.columns.type')}</th>
                <th>{t('timeOff.columns.status')}</th>
                <th>{t('timeOff.columns.inSchedule')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(mine.data ?? []).map((r) => (
                <tr key={r.id}>
                  <td>{period(r)}</td>
                  <td>{t(`timeOff.types.${r.type}`, r.type)}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[r.status] ?? 'bg-secondary'}`}>
                      {t(`timeOff.status.${r.status}`, r.status)}
                    </span>
                  </td>
                  <td>
                    {/* Approved is not the same as off. Approval writes an
                        unavailability row; until it exists, the optimizer has
                        never been told. */}
                    {r.status !== 'approved' ? (
                      <span className="text-muted">{t('common.emptyValue')}</span>
                    ) : r.unavailabilityId ? (
                      <span className="text-success">{t('timeOff.recorded')}</span>
                    ) : (
                      <span className="text-warning">{t('timeOff.notYetRecorded')}</span>
                    )}
                  </td>
                  <td className="text-end">
                    {r.status === 'pending' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary"
                        onClick={() => act(cancel.mutateAsync(r.id))}
                        disabled={cancel.isPending}
                      >
                        {t('common.cancel')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </QueryState>

      {canApprove && (
        <>
          <h2 className="h6">{t('timeOff.awaitingDecision')}</h2>
          <QueryState
            isLoading={queue.isLoading}
            isError={queue.isError}
            error={queue.error}
            onRetry={queue.refetch}
            isEmpty={(queue.data?.length ?? 0) === 0}
            loadingMessage={t('timeOff.loadingQueue')}
            empty={<p className="text-muted">{t('timeOff.emptyQueue')}</p>}
          >
            <div className="table-responsive">
              <table className="table table-sm align-middle">
                <thead>
                  <tr>
                    <th>{t('timeOff.columns.person')}</th>
                    <th>{t('timeOff.columns.period')}</th>
                    <th>{t('timeOff.columns.type')}</th>
                    <th>{t('timeOff.columns.reason')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(queue.data ?? []).map((r) => (
                    <tr key={r.id}>
                      <td>{r.userId}</td>
                      <td>{period(r)}</td>
                      <td>{t(`timeOff.types.${r.type}`, r.type)}</td>
                      <td className="text-muted">{r.reason ?? t('common.emptyValue')}</td>
                      <td className="text-end">
                        <div className="d-flex flex-wrap justify-content-end gap-2">
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-success"
                            onClick={() => act(approve.mutateAsync({ id: r.id }).then(showApproved))}
                            disabled={approve.isPending}
                          >
                            {t('timeOff.approve')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            onClick={() => act(reject.mutateAsync({ id: r.id }))}
                            disabled={reject.isPending}
                          >
                            {t('timeOff.reject')}
                          </button>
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
    </div>
  );
};

export default TimeOff;
