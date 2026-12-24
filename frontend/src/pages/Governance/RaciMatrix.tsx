/**
 * RaciMatrix — responsibility assignment matrix (RACI view).
 *
 * Fetches GET /api/responsibility-rules/matrix and renders a pivot table:
 *   rows    = unique permission codes
 *   columns = unique (subjectType, subjectId) combinations
 *   cells   = org unit responsible + optional delegated role
 *
 * An empty cell means no responsibility rule has been defined for that
 * (permission, subject) combination.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixEntry } from '../../services/responsibilityService';
import { ResponsibilitySubjectType } from '../../services/responsibilityService';
import { SUBJECT_TYPE_LABEL_KEYS, useResponsibilityMatrixQuery, useRuleSubjects } from '../../hooks/useGovernance';
import QueryState from '../../components/QueryState';

interface MatrixCol {
  key: string;
  subjectType: ResponsibilitySubjectType;
  subjectId: number | null;
  label: string;
}

const RaciMatrix: React.FC = () => {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const { nameOf } = useRuleSubjects();
  const unitName = (id: number) => nameOf('org_unit', id);

  const subjectLabel = (type: ResponsibilitySubjectType, id: number | null): string => {
    const typeLabel = t(SUBJECT_TYPE_LABEL_KEYS[type]);
    if (type === 'all') return typeLabel;
    if (id == null) return t('governance.raci.subjectAny', { type: typeLabel });
    return `${typeLabel} ${nameOf(type, id)}`;
  };

  const matrixQuery = useResponsibilityMatrixQuery();
  const entries = matrixQuery.data ?? [];

  // Derive unique permission codes (rows) and subject columns
  const filteredEntries = search.trim()
    ? entries.filter(
        (e) =>
          e.permissionCode.toLowerCase().includes(search.toLowerCase()) ||
          subjectLabel(e.subjectType, e.subjectId).toLowerCase().includes(search.toLowerCase())
      )
    : entries;

  const permCodes = Array.from(new Set(filteredEntries.map((e) => e.permissionCode))).sort();

  const colMap = new Map<string, MatrixCol>();
  filteredEntries.forEach((e) => {
    const key = `${e.subjectType}:${e.subjectId ?? 'null'}`;
    if (!colMap.has(key)) {
      colMap.set(key, {
        key,
        subjectType: e.subjectType,
        subjectId: e.subjectId,
        label: subjectLabel(e.subjectType, e.subjectId),
      });
    }
  });
  const cols = Array.from(colMap.values()).sort((a, b) => a.label.localeCompare(b.label));

  // Build lookup: permCode → colKey → entry
  const lookup = new Map<string, Map<string, MatrixEntry>>();
  filteredEntries.forEach((e) => {
    const colKey = `${e.subjectType}:${e.subjectId ?? 'null'}`;
    if (!lookup.has(e.permissionCode)) lookup.set(e.permissionCode, new Map());
    lookup.get(e.permissionCode)!.set(colKey, e);
  });

  return (
    <div className="container-fluid py-4">
      <div className="row mb-3">
        <div className="col d-flex align-items-center justify-content-between">
          <div>
            <h1 className="h3 mb-0">{t('governance.raci.title')}</h1>
            <p className="text-muted mb-0 small">{t('governance.raci.subtitle')}</p>
          </div>
          <button className="btn btn-sm btn-outline-primary" onClick={() => matrixQuery.refetch()} aria-label={t('governance.raci.refreshAriaLabel')}>
            <i className="bi bi-arrow-clockwise" aria-hidden="true"></i>
          </button>
        </div>
      </div>

      <div className="mb-3">
        <input
          type="search"
          className="form-control form-control-sm w-auto"
          placeholder={t('governance.raci.filterPlaceholder')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label={t('governance.raci.filterAriaLabel')}
        />
      </div>

      <div className="card">
        <div className="card-body p-0">
          <QueryState
            isLoading={matrixQuery.isLoading}
            isError={matrixQuery.isError}
            error={matrixQuery.error}
            onRetry={() => matrixQuery.refetch()}
            loadingMessage={t('governance.raci.loading')}
            isEmpty={entries.length === 0}
            empty={
              <div className="text-center text-muted py-5">
                <i className="bi bi-grid-3x3 fs-3 d-block mb-2" aria-hidden="true"></i>
                {t('governance.raci.noneDefined')}
              </div>
            }
          >
            {permCodes.length === 0 ? (
              <div className="text-center text-muted py-5">
                <i className="bi bi-grid-3x3 fs-3 d-block mb-2" aria-hidden="true"></i>
                {t('governance.raci.noneMatchFilter')}
              </div>
            ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table table-bordered table-sm mb-0 align-middle">
                <thead className="table-light">
                  <tr>
                    <th scope="col" className="text-nowrap" style={{ minWidth: 200 }}>
                      {t('governance.raci.permissionCodeHeader')}
                    </th>
                    {cols.map((col) => (
                      <th key={col.key} scope="col" className="text-nowrap text-center small" style={{ minWidth: 140 }}>
                        <span className="badge bg-secondary-subtle text-secondary-emphasis">
                          {t(SUBJECT_TYPE_LABEL_KEYS[col.subjectType])}
                        </span>
                        {col.subjectId != null && (
                          <span className="d-block text-muted mt-1">{nameOf(col.subjectType, col.subjectId)}</span>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {permCodes.map((code) => (
                    <tr key={code}>
                      <td className="fw-semibold small font-monospace">{code}</td>
                      {cols.map((col) => {
                        const entry = lookup.get(code)?.get(col.key);
                        return (
                          <td key={col.key} className="text-center small">
                            {entry ? (
                              <div>
                                {entry.rules.map((r) => (
                                  <div key={r.id} className="mb-1">
                                    <span
                                      className="badge bg-success-subtle text-success-emphasis"
                                      title={r.description ?? ''}
                                    >
                                      {unitName(r.responsibleOrgUnitId)}
                                    </span>
                                    {r.delegatedToRoleId != null && (
                                      <span className="badge bg-info-subtle text-info-emphasis ms-1">
                                        {t('governance.raci.roleBadge', { name: nameOf('role', r.delegatedToRoleId) })}
                                      </span>
                                    )}
                                    {!r.isActive && (
                                      <span className="badge bg-secondary ms-1">{t('governance.raci.inactive')}</span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <span className="text-muted">{t('common.emptyValue')}</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )}
          </QueryState>
        </div>
        {permCodes.length > 0 && (
          <div className="card-footer text-muted small">
            {t('governance.raci.footerCounts', {
              permissions:
                permCodes.length === 1
                  ? t('governance.raci.permissionsOne', { count: permCodes.length })
                  : t('governance.raci.permissionsOther', { count: permCodes.length }),
              subjects:
                cols.length === 1
                  ? t('governance.raci.subjectsOne', { count: cols.length })
                  : t('governance.raci.subjectsOther', { count: cols.length }),
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default RaciMatrix;
