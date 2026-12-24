/**
 * The reports that point at something to look into, for the dates of the page:
 * unusual punches, broken working-time rules and the skills of a department.
 *
 * Each card says how its numbers are made, because none of them is a verdict:
 * a recorded broken rule may be an assignment that was refused, and one person
 * can cover several of the shifts that need a skill.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import BarChart from '../../components/BarChart';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import { useDepartmentsQuery } from '../../hooks/useDepartments';
import {
  useAttendanceAnomaliesQuery,
  useSkillGapQuery,
  useViolationsPerDayQuery,
} from '../../hooks/useReports';
import { formatDate, formatTime } from '../../utils/format';

interface Props {
  start: string;
  end: string;
}

const dateTime = (value: string | null): string => (value ? `${formatDate(value)} ${formatTime(value)}` : '—');

const ControlReports: React.FC<Props> = ({ start, end }) => {
  const { t } = useTranslation();
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const anomalies = useAttendanceAnomaliesQuery(start, end);
  const violations = useViolationsPerDayQuery(start, end);
  const departments = useDepartmentsQuery();
  const skills = useSkillGapQuery(departmentId, start, end);

  const ruleName = (code: string) => t(`reports.violations.rules.${code}`, code);
  const perRule = new Map<string, number>();
  for (const { code, count } of violations.data ?? []) perRule.set(code, (perRule.get(code) ?? 0) + count);
  const noData = <span className="text-muted">{t('reports.noDataForRange')}</span>;

  return (
    <>
      <section className="card mb-4" aria-labelledby="rep-anomalies">
        <div className="card-header" id="rep-anomalies">{t('reports.anomalies.title')}</div>
        <div className="card-body">
          <p className="text-muted small">{t('reports.anomalies.help')}</p>
          <QueryState
            isLoading={anomalies.isLoading}
            isError={anomalies.isError}
            error={anomalies.error}
            onRetry={() => anomalies.refetch()}
            isEmpty={anomalies.data?.length === 0}
            empty={noData}
          >
            <div className="table-responsive">
              <table className="table table-sm mb-0">
                <thead>
                  <tr>
                    <th scope="col">{t('reports.columns.user')}</th>
                    <th scope="col">{t('reports.anomalies.what')}</th>
                    <th scope="col" className="text-end">{t('reports.anomalies.minutes')}</th>
                    <th scope="col">{t('attendance.columns.clockIn')}</th>
                    <th scope="col">{t('attendance.columns.clockOut')}</th>
                  </tr>
                </thead>
                <tbody>
                  {anomalies.data?.map((row) => (
                    <tr key={`${row.attendanceRecordId}-${row.type}`}>
                      <td>{row.fullName}</td>
                      <td>{t(`reports.anomalies.types.${row.type}`, row.type)}</td>
                      <td className="text-end">{row.minutes ?? '—'}</td>
                      <td>{dateTime(row.clockIn)}</td>
                      <td>{dateTime(row.clockOut)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </QueryState>
        </div>
      </section>

      <section className="card mb-4" aria-labelledby="rep-violations">
        <div className="card-header" id="rep-violations">{t('reports.violations.title')}</div>
        <div className="card-body">
          <p className="text-muted small">{t('reports.violations.help')}</p>
          <QueryState
            isLoading={violations.isLoading}
            isError={violations.isError}
            error={violations.error}
            onRetry={() => violations.refetch()}
            isEmpty={violations.data?.length === 0}
            empty={noData}
          >
            <BarChart
              caption={t('reports.violations.chartCaption')}
              data={Array.from(perRule)
                .sort(([, a], [, b]) => b - a)
                .map(([code, value]) => ({ label: ruleName(code), value }))}
            />
            <div className="table-responsive mt-3">
              <table className="table table-sm mb-0">
                <thead>
                  <tr>
                    <th scope="col">{t('reports.violations.day')}</th>
                    <th scope="col">{t('reports.violations.rule')}</th>
                    <th scope="col" className="text-end">{t('reports.violations.count')}</th>
                  </tr>
                </thead>
                <tbody>
                  {violations.data?.map((row) => (
                    <tr key={`${row.date}-${row.code}`}>
                      <td>{formatDate(row.date)}</td>
                      <td>{ruleName(row.code)}</td>
                      <td className="text-end">{row.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </QueryState>
        </div>
      </section>

      <section className="card mb-4" aria-labelledby="rep-skills">
        <div className="card-header d-flex align-items-center gap-3">
          <span id="rep-skills">{t('reports.skillGap.title')}</span>
          <select
            className="form-select form-select-sm w-auto"
            value={departmentId ?? ''}
            onChange={(e) => setDepartmentId(e.target.value ? Number(e.target.value) : null)}
            aria-label={t('reports.columns.department')}
          >
            <option value="">{t('reports.skillGap.choose')}</option>
            {departments.data?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>
        <div className="card-body">
          <p className="text-muted small">{t('reports.skillGap.help')}</p>
          {departments.isError && <ErrorAlert error={departments.error} onRetry={() => departments.refetch()} />}
          {departmentId !== null && (
            <QueryState
              isLoading={skills.isLoading}
              isError={skills.isError}
              error={skills.error}
              onRetry={() => skills.refetch()}
              isEmpty={skills.data?.length === 0}
              empty={<span className="text-muted">{t('reports.skillGap.none')}</span>}
            >
              <div className="table-responsive">
                <table className="table table-sm mb-0">
                  <thead>
                    <tr>
                      <th scope="col">{t('reports.skillGap.skill')}</th>
                      <th scope="col" className="text-end">{t('reports.skillGap.demand')}</th>
                      <th scope="col" className="text-end">{t('reports.skillGap.supply')}</th>
                      <th scope="col" className="text-end">{t('reports.skillGap.gap')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {skills.data?.map((row) => (
                      <tr key={row.skillId}>
                        <td>{row.skillName}</td>
                        <td className="text-end">{row.demand}</td>
                        <td className="text-end">{row.supply}</td>
                        <td className="text-end">{row.gap}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </QueryState>
          )}
        </div>
      </section>
    </>
  );
};

export default ControlReports;
