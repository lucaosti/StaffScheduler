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
 * The leave a vacation uses is counted by the server, for the form before it is
 * sent and for whoever decides. It informs, and blocks nothing.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createTimeOffBody } from '@staff-scheduler/shared';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import DateRangeFields, { type DateRange } from '../../components/DateRangeFields';
import DecisionButtons from '../../components/DecisionButtons';
import PersonOptions from '../../components/PersonOptions';
import QueryState from '../../components/QueryState';
import { usePeopleQuery } from '../../hooks/useEmployees';
import { useLeaveUsageQuery, useTimeOffQuery, useTimeOffMutations } from '../../hooks/useTimeOff';
import type { CreateTimeOffBody } from '../../services/timeOffService';
import type { LeaveYear, TimeOffRequest } from '../../types';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { todayIso } from '../../utils/format';
import ConfirmModal from '../../components/ConfirmModal';
import ExportCsvLink from '../../components/ExportCsvLink';
import Unavailability from './Unavailability';

const STATUS_BADGE: Record<string, string> = {
  pending: 'bg-warning text-dark',
  approved: 'bg-success',
  rejected: 'bg-danger',
  cancelled: 'bg-secondary',
};

const TYPES = ['vacation', 'sick', 'personal', 'other'] as const;

const toId = (value: string | number | undefined) => (value ? Number(value) : undefined);

const describeShift = (s: NonNullable<TimeOffRequest['uncoveredShifts']>[number]): string =>
  `${s.date} ${s.startTime.slice(0, 5)}–${s.endTime.slice(0, 5)} ${s.departmentName}`;

const TimeOff: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { message, run: act } = useActionFeedback();
  const canApprove = can(user, 'timeoff.approve');
  const canRecord = canApprove && can(user, 'employee.read');

  const {
    register,
    handleSubmit,
    getValues,
    setValue,
    watch,
    formState: { errors },
  } = useForm<CreateTimeOffBody>({
    resolver: zodResolver(createTimeOffBody),
    defaultValues: { startDate: todayIso(), endDate: todayIso(), type: 'vacation', reason: '' },
  });
  const [userId, startDate, endDate, type] = watch(['userId', 'startDate', 'endDate', 'type']);
  const [partOfDay, setPartOfDay] = useState(false);
  /** The absence this visit approved or recorded last, with the shifts it left open. */
  const [approved, setApproved] = useState<TimeOffRequest | null>(null);
  const [withdrawing, setWithdrawing] = useState<TimeOffRequest | null>(null);

  const people = usePeopleQuery({ enabled: canRecord });
  const [range, setRange] = useState<DateRange>({ startDate: todayIso(-30) });
  const mine = useTimeOffQuery({ ...(user?.id ? { userId: Number(user.id) } : {}), ...range });
  // Only asked for by someone who can act on it: a queue nobody may decide is
  // a list of other people's private business. Without dates: a request that
  // waits must show however old it is.
  const queue = useTimeOffQuery({ status: 'pending' }, canApprove);
  const usesLeave = type === 'vacation' && startDate !== '' && startDate <= endDate;
  const leave = useLeaveUsageQuery({ userId, startDate, endDate, partOfDay }, usesLeave);
  const { request, cancel } = useTimeOffMutations();

  /** Opens the staffing of a shift on the shifts page. */
  const staffingPath = (shiftId: number) => `/shifts?staff=${shiftId}`;

  const showApproved = ({ data }: { data?: TimeOffRequest }) =>
    setApproved(data?.status === 'approved' ? data : null);

  const submit = handleSubmit((values) =>
    act(
      request.mutateAsync({ ...values, reason: values.reason || undefined }).then((response) => {
        setValue('userId', undefined);
        setValue('reason', '');
        showApproved(response);
      })
    )
  );

  const period = (r: TimeOffRequest): string => {
    if (r.startTime && r.endTime) return `${r.startDate} ${r.startTime.slice(0, 5)}–${r.endTime.slice(0, 5)}`;
    return r.startDate === r.endDate ? r.startDate : t('timeOff.periodRange', { start: r.startDate, end: r.endDate });
  };

  const describeLeave = (years: LeaveYear[] = []): string =>
    years
      .map(({ entitlement, ...y }) =>
        entitlement === null
          ? t('timeOff.leaveWithoutEntitlement', y)
          : t('timeOff.leaveOfYear', { ...y, entitlement, left: entitlement - y.taken - y.requested })
      )
      .join('; ');

  return (
    <div className="container-fluid py-3 timeoff-page">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <h1 className="h4 mb-0">{t('timeOff.title')}</h1>
        <ExportCsvLink
          path="/time-off/export"
          params={{ ...range }}
          disabled={!canApprove && (mine.data?.length ?? 0) === 0}
        />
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

      <form className="row g-2 align-items-end mb-4" aria-label={t('timeOff.request')} onSubmit={submit}>
        {canRecord && (
          <div className="col-auto">
            <label className="form-label" htmlFor="timeoff-person">{t('timeOff.person')}</label>
            <select
              id="timeoff-person"
              className="form-select"
              {...register('userId', { setValueAs: toId })}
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
            {...register('startDate', {
              onChange: (e) => { if (partOfDay) setValue('endDate', e.target.value); },
            })}
            required
          />
        </div>
        {partOfDay ? (
          <>
            <div className="col-auto">
              <label className="form-label" htmlFor="timeoff-start-time">{t('timeOff.fromTime')}</label>
              <input
                id="timeoff-start-time"
                type="time"
                className="form-control"
                {...register('startTime', { shouldUnregister: true })}
                required
              />
            </div>
            <div className="col-auto">
              <label className="form-label" htmlFor="timeoff-end-time">{t('timeOff.toTime')}</label>
              <input
                id="timeoff-end-time"
                type="time"
                className={`form-control${errors.endTime ? ' is-invalid' : ''}`}
                {...register('endTime', { shouldUnregister: true })}
                required
              />
              {errors.endTime && <div className="invalid-feedback">{errors.endTime.message}</div>}
            </div>
          </>
        ) : (
          <div className="col-auto">
            <label className="form-label" htmlFor="timeoff-to">{t('timeOff.to')}</label>
            <input
              id="timeoff-to"
              type="date"
              className={`form-control${errors.endDate ? ' is-invalid' : ''}`}
              {...register('endDate')}
              required
            />
            {errors.endDate && <div className="invalid-feedback">{errors.endDate.message}</div>}
          </div>
        )}
        <div className="col-auto">
          <div className="form-check mb-2">
            <input
              id="timeoff-part"
              type="checkbox"
              className="form-check-input"
              checked={partOfDay}
              onChange={(e) => {
                setPartOfDay(e.target.checked);
                if (e.target.checked) setValue('endDate', getValues('startDate'));
              }}
            />
            <label className="form-check-label" htmlFor="timeoff-part">{t('timeOff.partOfDay')}</label>
          </div>
        </div>
        <div className="col-auto">
          <label className="form-label" htmlFor="timeoff-type">{t('timeOff.type')}</label>
          <select
            id="timeoff-type"
            className="form-select"
            {...register('type')}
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
            className={`form-control${errors.reason ? ' is-invalid' : ''}`}
            {...register('reason')}
          />
          {errors.reason && <div className="invalid-feedback">{errors.reason.message}</div>}
        </div>
        <div className="col-auto">
          <button type="submit" className="btn btn-primary" disabled={request.isPending}>
            {userId ? t('timeOff.recordAbsence') : t('timeOff.request')}
          </button>
        </div>
        {usesLeave && !!leave.data?.length && (
          <div className="col-12" role="status">
            <strong>{t('timeOff.columns.leave')}</strong> {describeLeave(leave.data)}
          </div>
        )}
      </form>

      <h2 className="h6">{t('timeOff.myRequests')}</h2>
      <div className="mb-3">
        <DateRangeFields value={range} onChange={setRange} />
      </div>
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
                    {r.reviewNotes && <span className="text-muted small d-block">{r.reviewNotes}</span>}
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
                    {r.status === 'approved' && r.startDate > todayIso() && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary"
                        onClick={() => setWithdrawing(r)}
                        disabled={cancel.isPending}
                      >
                        {t('timeOff.withdraw')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </QueryState>

      <Unavailability />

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
                    <th>{t('timeOff.columns.leave')}</th>
                    <th>{t('timeOff.columns.reason')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(queue.data ?? []).map((r) => (
                    <tr key={r.id}>
                      <td>{r.userName}</td>
                      <td>{period(r)}</td>
                      <td>{t(`timeOff.types.${r.type}`, r.type)}</td>
                      <td>{describeLeave(r.leave) || t('common.emptyValue')}</td>
                      <td className="text-muted">{r.reason ?? t('common.emptyValue')}</td>
                      <td className="text-end">
                        {r.pendingApprovalId && (
                          <DecisionButtons
                            pendingApprovalId={r.pendingApprovalId}
                            subject={`${r.userName}, ${period(r)}`}
                            onDecided={(response) => showApproved(response as { data?: TimeOffRequest })}
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </QueryState>

          <Unavailability team />
        </>
      )}

      <ConfirmModal
        show={withdrawing !== null}
        title={t('timeOff.withdrawTitle')}
        message={t('timeOff.withdrawMessage')}
        confirmLabel={t('timeOff.withdraw')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          act(cancel.mutateAsync(withdrawing!.id));
          setWithdrawing(null);
        }}
        onCancel={() => setWithdrawing(null)}
      />
    </div>
  );
};

export default TimeOff;
