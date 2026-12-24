/**
 * Attendance — clock-in/clock-out for the current user, plus an approval
 * queue and cost-estimate panel for users holding attendance.approve /
 * attendance.read (Manager/Administrator by default).
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import { todayIso } from '../../utils/format';
import ExportCsvLink from '../../components/ExportCsvLink';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import ButtonSpinner from '../../components/ButtonSpinner';
import DateRangeFields, { type DateRange } from '../../components/DateRangeFields';
import {
  useMyAttendanceQuery,
  useAttendanceReviewQuery,
  useAttendanceCostQuery,
  useAttendanceMutations,
} from '../../hooks/useAttendance';
import { useEnabledModules } from '../../hooks/useModules';
import { useFormatCurrency } from '../../hooks/useSystemSettings';
import type { AttendanceRecord } from '../../types';
import RecordModal from './RecordModal';
import Timesheets from './Timesheets';

const STATUS_BADGE: Record<string, string> = {
  pending: 'bg-warning text-dark',
  approved: 'bg-success',
  rejected: 'bg-danger',
};

/** The period the histories open on. */
const lastMonth = (): DateRange => ({ startDate: todayIso(-30) });

const formatDateTime = (value?: string | Date | null): string => {
  if (!value) return '—';
  try { return new Date(value).toLocaleString(); } catch { return String(value); }
};


const Attendance: React.FC = () => {
  const { t } = useTranslation();
  const formatCurrency = useFormatCurrency();
  const { user } = useAuth();
  const canApprove = can(user, 'attendance.approve');
  const { isModuleOn } = useEnabledModules();
  const canRead = can(user, 'attendance.read');
  const canReadCost = canRead && isModuleOn('budgets');

  // One-off action error (a failed mutation), separate from a load error.
  const [actionError, setActionError] = useState<string | null>(null);
  const [range, setRange] = useState(lastMonth);
  const [reviewStatus, setReviewStatus] = useState<AttendanceRecord['status']>('pending');
  // Open at first: a punch that waits for a decision must show however old it is.
  const [reviewRange, setReviewRange] = useState<DateRange>({});
  // The open form: with a record it corrects it, without one it adds one.
  const [editing, setEditing] = useState<{ record?: AttendanceRecord } | null>(null);

  // Server state via TanStack Query; queries are gated by permission so a
  // non-approver never fetches the queue and a caller without attendance.read never fetches
  // the estimate. Mutations invalidate the attendance keys, so an action
  // refreshes exactly the affected lists.
  const userId = user?.id ? Number(user.id) : undefined;
  const recordsQuery = useMyAttendanceQuery({ userId, ...range });
  // Read on its own: it may have started before the dates of the list.
  const openQuery = useMyAttendanceQuery({ userId, open: true });
  const reviewQuery = useAttendanceReviewQuery(canApprove, { status: reviewStatus, ...reviewRange });
  const costQuery = useAttendanceCostQuery(canReadCost, todayIso(-30), todayIso());
  const { clockInMutation, clockOutMutation, decisionMutation, saveMutation } = useAttendanceMutations();

  const myRecords = recordsQuery.data ?? [];
  const toReview = reviewQuery.data ?? [];
  const cost = costQuery.data ?? null;
  // A failed estimate hides the panel; it is no reason for a banner on the punch page.
  const costError = costQuery.isError ? (costQuery.error as Error).message : null;
  const acting = clockInMutation.isPending || clockOutMutation.isPending || decisionMutation.isPending;

  const openRecord = openQuery.data?.[0] ?? null;

  /**
   * Best-effort geolocation: if the browser or the user denies it, clock-in
   * still proceeds with no coordinates. Whether that's actually acceptable is
   * a server-side decision (AttendanceService.clockIn) based on whether the
   * caller's department has an active geofence — the client doesn't need to
   * know that in advance, it just sends what it has.
   */
  const getLocation = (): Promise<{ latitude: number; longitude: number } | undefined> =>
    new Promise((resolve) => {
      if (!navigator.geolocation) {
        resolve(undefined);
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (position) => resolve({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
        () => resolve(undefined),
        { timeout: 5000 }
      );
    });

  const handleClockIn = async () => {
    setActionError(null);
    try {
      const location = await getLocation();
      await clockInMutation.mutateAsync(location);
    } catch (e) {
      setActionError((e as Error).message ?? t('attendance.clockInFailed'));
    }
  };

  const handleClockOut = async () => {
    if (!openRecord) return;
    setActionError(null);
    try {
      await clockOutMutation.mutateAsync(openRecord.id);
    } catch (e) {
      setActionError((e as Error).message ?? t('attendance.clockOutFailed'));
    }
  };

  const handleDecision = async (id: number | string, decision: 'approve' | 'reject') => {
    setActionError(null);
    try {
      await decisionMutation.mutateAsync({ id, decision });
    } catch (e) {
      setActionError((e as Error).message ?? t('attendance.actionFailed'));
    }
  };

  const openForm = (record?: AttendanceRecord) => {
    saveMutation.reset();
    setEditing({ record });
  };

  return (
    <div className="container-fluid py-4">
      <div className="row mb-3">
        <div className="col d-flex justify-content-between align-items-start">
          <div>
            <h1 className="h3 mb-0">{t('attendance.title')}</h1>
            <p className="text-muted mb-0 small">{t('attendance.subtitle')}</p>
          </div>
          {/* An approver exports what their filters select; everyone else gets
              their own records, which the endpoint enforces rather than trusts. */}
          <ExportCsvLink
            path="/attendance/export"
            params={{ ...range }}
            disabled={!canApprove && !canRead && myRecords.length === 0}
          />
        </div>
      </div>

      {actionError && <ErrorAlert message={actionError} />}

      <div className="card mb-4">
        <div className="card-body d-flex align-items-center justify-content-between">
          <div>
            <div className="fw-semibold">{t('attendance.yourStatus')}</div>
            <div className="text-muted small">
              {openRecord ? t('attendance.clockedInAt', { time: formatDateTime(openRecord.clockIn) }) : t('attendance.notClockedIn')}
            </div>
          </div>
          <button
            className={`btn ${openRecord ? 'btn-danger' : 'btn-success'}`}
            onClick={openRecord ? handleClockOut : handleClockIn}
            disabled={acting}
          >
            {acting ? (
              <ButtonSpinner />
            ) : (
              <i className={`bi ${openRecord ? 'bi-box-arrow-right' : 'bi-box-arrow-in-right'} me-1`} aria-hidden="true"></i>
            )}
            {openRecord ? t('attendance.clockOut') : t('attendance.clockIn')}
          </button>
        </div>
      </div>

      <div className="card mb-4">
        <div className="card-header">{t('attendance.recentPunches')}</div>
        <div className="card-body p-0">
          <div className="p-3">
            <DateRangeFields value={range} onChange={setRange} />
          </div>
          <QueryState
            isLoading={recordsQuery.isLoading}
            isError={recordsQuery.isError}
            error={recordsQuery.error}
            onRetry={() => recordsQuery.refetch()}
            isEmpty={myRecords.length === 0}
            empty={<div className="text-center text-muted py-4">{t('attendance.noRecords')}</div>}
          >
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead className="table-light">
                  <tr>
                    <th scope="col">{t('attendance.columns.clockIn')}</th>
                    <th scope="col">{t('attendance.columns.clockOut')}</th>
                    <th scope="col">{t('attendance.columns.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {myRecords.map((r) => (
                    <tr key={r.id}>
                      <td className="small">{formatDateTime(r.clockIn)}</td>
                      <td className="small">{formatDateTime(r.clockOut)}</td>
                      <td><span className={`badge ${STATUS_BADGE[r.status]}`}>{t(`attendance.status.${r.status}`, r.status)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </QueryState>
        </div>
      </div>

      {canApprove && (
        <div className="card mb-4">
          <div className="card-header d-flex align-items-center gap-2">
            <span className="me-auto">{t('attendance.review')}</span>
            <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => openForm()}>
              {t('attendance.addRecord')}
            </button>
            <select
              className="form-select form-select-sm w-auto"
              aria-label={t('attendance.columns.status')}
              value={reviewStatus}
              onChange={(e) => {
                const status = e.target.value as AttendanceRecord['status'];
                setReviewStatus(status);
                setReviewRange(status === 'pending' ? {} : lastMonth());
              }}
            >
              {Object.keys(STATUS_BADGE).map((status) => (
                <option key={status} value={status}>{t(`attendance.status.${status}`)}</option>
              ))}
            </select>
          </div>
          <div className="card-body p-0">
            <div className="p-3">
              <DateRangeFields value={reviewRange} onChange={setReviewRange} />
            </div>
            <QueryState
              isLoading={reviewQuery.isLoading}
              isError={reviewQuery.isError}
              error={reviewQuery.error}
              onRetry={() => reviewQuery.refetch()}
              isEmpty={toReview.length === 0}
              empty={
                <div className="text-center text-muted py-4">
                  <i className="bi bi-inbox fs-3 d-block mb-2" aria-hidden="true"></i>{t('attendance.nothingWaiting')}
                </div>
              }
            >
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead className="table-light">
                    <tr>
                      <th scope="col">{t('attendance.columns.userId')}</th>
                      <th scope="col">{t('attendance.columns.clockIn')}</th>
                      <th scope="col">{t('attendance.columns.clockOut')}</th>
                      <th scope="col" className="text-end">{t('attendance.columns.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {toReview.map((r) => (
                      <tr key={r.id}>
                        <td className="small text-muted">{r.userId}</td>
                        <td className="small">{formatDateTime(r.clockIn)}</td>
                        <td className="small">{formatDateTime(r.clockOut)}</td>
                        <td className="text-end">
                          <button
                            className="btn btn-sm btn-outline-secondary me-1"
                            disabled={acting}
                            onClick={() => openForm(r)}
                            aria-label={t('attendance.correctRecord', { id: r.id })}
                          >
                            <i className="bi bi-pencil" aria-hidden="true"></i>
                          </button>
                          {r.status === 'pending' && (
                            <>
                              <button
                                className="btn btn-sm btn-success me-1"
                                disabled={acting}
                                onClick={() => handleDecision(r.id, 'approve')}
                                aria-label={t('attendance.approveRecord', { id: r.id })}
                              >
                                <i className="bi bi-check" aria-hidden="true"></i>
                              </button>
                              <button
                                className="btn btn-sm btn-danger"
                                disabled={acting}
                                onClick={() => handleDecision(r.id, 'reject')}
                                aria-label={t('attendance.rejectRecord', { id: r.id })}
                              >
                                <i className="bi bi-x" aria-hidden="true"></i>
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </QueryState>
          </div>
        </div>
      )}

      {editing && (
        <RecordModal
          record={editing.record}
          isSaving={saveMutation.isPending}
          error={saveMutation.error}
          onClose={() => setEditing(null)}
          onSubmit={(personId, times) =>
            saveMutation.mutate({ id: editing.record?.id, userId: personId, times }, { onSuccess: () => setEditing(null) })
          }
        />
      )}

      {canRead && <Timesheets canClose={canApprove} />}

      {canReadCost && cost && !costError && (
        <div className="card">
          <div className="card-header">{t('attendance.laborCostTitle')}</div>
          <div className="card-body">
            <div className="row text-center">
              <div className="col">
                <div className="text-muted small">{t('attendance.planned')}</div>
                <div className="fs-4">{formatCurrency(cost.plannedCost)}</div>
                <div className="text-muted small">{t('attendance.hoursValue', { hours: cost.plannedHours.toFixed(1) })}</div>
              </div>
              <div className="col">
                <div className="text-muted small">{t('attendance.actualApproved')}</div>
                <div className="fs-4">{formatCurrency(cost.actualCost)}</div>
                <div className="text-muted small">{t('attendance.hoursValue', { hours: cost.actualHours.toFixed(1) })}</div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Attendance;
