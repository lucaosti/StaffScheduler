/**
 * Hours per person of an org unit, and the closing of attendance periods.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmModal from '../../components/ConfirmModal';
import ErrorAlert from '../../components/ErrorAlert';
import ExportCsvLink from '../../components/ExportCsvLink';
import QueryState from '../../components/QueryState';
import { useClosedPeriodsQuery, usePeriodMutations, useTimesheetQuery } from '../../hooks/useAttendance';
import { useOrgUnitsQuery } from '../../hooks/useOrg';
import type { AttendancePeriod } from '../../types';
import { formatDate, todayIso } from '../../utils/format';

interface Props {
  canClose: boolean;
}

const Timesheets: React.FC<Props> = ({ canClose }) => {
  const { t } = useTranslation();
  const [orgUnitId, setOrgUnitId] = useState(0);
  const [startDate, setStartDate] = useState(todayIso(-7));
  const [endDate, setEndDate] = useState(todayIso(-1));
  const [reopening, setReopening] = useState<AttendancePeriod | null>(null);

  const period = { orgUnitId, startDate, endDate };
  const unitsQuery = useOrgUnitsQuery();
  const timesheetQuery = useTimesheetQuery(period);
  const periodsQuery = useClosedPeriodsQuery();
  const { closeMutation, reopenMutation } = usePeriodMutations();

  const timesheet = timesheetQuery.data;
  const periods = periodsQuery.data ?? [];
  const error = closeMutation.error ?? reopenMutation.error ?? unitsQuery.error;

  const closeCurrent = () => {
    reopenMutation.reset();
    closeMutation.mutate(period);
  };
  const reopen = (id: number) => {
    closeMutation.reset();
    reopenMutation.mutate(id);
    setReopening(null);
  };

  return (
    <div className="card mb-4">
      <div className="card-header">{t('attendance.timesheets')}</div>
      <div className="card-body">
        {error && <ErrorAlert error={error} />}
        <div className="row g-3 align-items-end mb-3">
          <div className="col-md-4">
            <label htmlFor="timesheet-unit" className="form-label">{t('attendance.orgUnit')}</label>
            <select
              id="timesheet-unit"
              className="form-select"
              value={orgUnitId}
              onChange={(e) => setOrgUnitId(Number(e.target.value))}
            >
              <option value={0}>{t('attendance.chooseOrgUnit')}</option>
              {unitsQuery.data?.units.map((unit) => (
                <option key={unit.id} value={unit.id}>{unit.name}</option>
              ))}
            </select>
          </div>
          <div className="col-md-3">
            <label htmlFor="timesheet-start" className="form-label">{t('attendance.firstDay')}</label>
            <input
              id="timesheet-start"
              type="date"
              className="form-control"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </div>
          <div className="col-md-3">
            <label htmlFor="timesheet-end" className="form-label">{t('attendance.lastDay')}</label>
            <input
              id="timesheet-end"
              type="date"
              className="form-control"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          {canClose && (
            <div className="col-md-2">
              <button
                type="button"
                className="btn btn-primary w-100"
                disabled={!timesheet || timesheet.closedPeriodId !== null || closeMutation.isPending}
                onClick={closeCurrent}
              >
                {t('attendance.closePeriod')}
              </button>
            </div>
          )}
        </div>

        <QueryState
          isLoading={timesheetQuery.isLoading}
          isError={timesheetQuery.isError}
          error={timesheetQuery.error}
          onRetry={() => timesheetQuery.refetch()}
        >
          {timesheet && (
            <>
              {timesheet.pendingRecords > 0 && (
                <div className="alert alert-warning">
                  {t('attendance.pendingRecords', { records: timesheet.pendingRecords })}
                </div>
              )}
              <div className="table-responsive">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t('attendance.person')}</th>
                      <th className="text-end">{t('attendance.ordinaryHours')}</th>
                      <th className="text-end">{t('attendance.overtimeHours')}</th>
                      <th className="text-end">{t('attendance.totalHours')}</th>
                      <th className="text-end">{t('attendance.nightHours')}</th>
                      <th className="text-end">{t('attendance.sundayHours')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {timesheet.lines.map((line) => (
                      <tr key={line.userId}>
                        <td>{line.fullName}</td>
                        <td className="text-end">{line.ordinaryHours.toFixed(2)}</td>
                        <td className="text-end">{line.overtimeHours.toFixed(2)}</td>
                        <td className="text-end">{line.totalHours.toFixed(2)}</td>
                        <td className="text-end">{line.nightHours.toFixed(2)}</td>
                        <td className="text-end">{line.sundayHours.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </QueryState>

        <h6>{t('attendance.closedPeriods')}</h6>
        <QueryState
          isLoading={periodsQuery.isLoading}
          isError={periodsQuery.isError}
          error={periodsQuery.error}
          onRetry={() => periodsQuery.refetch()}
          isEmpty={periods.length === 0}
          empty={<p className="text-muted mb-0">{t('attendance.noClosedPeriods')}</p>}
        >
          <ul className="list-group">
            {periods.map((closed) => (
              <li key={closed.id} className="list-group-item d-flex justify-content-between align-items-center">
                <span>
                  {closed.orgUnitName}{' '}
                  <span className="text-muted">
                    {t('common.timeRange', { start: formatDate(closed.startDate), end: formatDate(closed.endDate) })}
                  </span>
                </span>
                <span>
                  <ExportCsvLink path={`/attendance/periods/${closed.id}/export`} />
                  {canClose && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-danger ms-2"
                      disabled={reopenMutation.isPending}
                      onClick={() => setReopening(closed)}
                    >
                      {t('attendance.reopen')}
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </QueryState>
      </div>

      <ConfirmModal
        show={reopening !== null}
        title={t('attendance.reopenTitle')}
        message={t('attendance.reopenMessage')}
        confirmLabel={t('attendance.reopen')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => reopen(reopening!.id)}
        onCancel={() => setReopening(null)}
      />
    </div>
  );
};

export default Timesheets;
