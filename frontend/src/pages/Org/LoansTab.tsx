/**
 * LoansTab — create a cross-department loan request, view the list, decide
 * pending ones and end approved ones. Auto-approval is decided server-side by the
 * `Loan.Request` workflow; this just shows whatever `status` the backend returns.
 * See OrgManagement.tsx.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Employee, OrgUnit } from '../../types';
import * as orgService from '../../services/orgService';
import type { EmployeeLoan } from '../../services/orgService';
import { useAuth } from '../../contexts/AuthContext';
import { todayIso } from '../../utils/format';
import { can } from '../../utils/permissions';
import { personName } from '../../utils/personName';
import EmptyState from '../../components/EmptyState';
import PersonOptions from '../../components/PersonOptions';

interface Props {
  units: OrgUnit[];
  loans: EmployeeLoan[];
  people: Employee[];
  refreshLoans: () => void;
  setError: (message: string | null) => void;
}

const LoansTab: React.FC<Props> = ({ units, loans, people, refreshLoans, setError }) => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canRequest = can(user, 'loan.request');
  const canDecide = can(user, 'loan.approve');
  const [busy, setBusy] = useState(false);
  const unitName = (id: number) => units.find((u) => u.id === id)?.name ?? `#${id}`;
  const [loanForm, setLoanForm] = useState({
    userId: '',
    fromOrgUnitId: '',
    toOrgUnitId: '',
    startDate: '',
    endDate: '',
    reason: '',
  });

  const handleCreateLoan = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await orgService.createLoan({
        userId: Number(loanForm.userId),
        fromOrgUnitId: Number(loanForm.fromOrgUnitId),
        toOrgUnitId: Number(loanForm.toOrgUnitId),
        startDate: loanForm.startDate,
        endDate: loanForm.endDate,
        reason: loanForm.reason || undefined,
      });
      setLoanForm({ userId: '', fromOrgUnitId: '', toOrgUnitId: '', startDate: '', endDate: '', reason: '' });
      await refreshLoans();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleApproveLoan = async (id: number) => {
    setBusy(true);
    setError(null);
    try {
      await orgService.approveLoan(id);
      await refreshLoans();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRejectLoan = async (id: number) => {
    setBusy(true);
    setError(null);
    try {
      await orgService.rejectLoan(id);
      await refreshLoans();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelLoan = async (id: number) => {
    setBusy(true);
    setError(null);
    try {
      await orgService.cancelLoan(id);
      await refreshLoans();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <div className="card-body">
        {canRequest && (
          <form className="row g-2 mb-3" onSubmit={handleCreateLoan}>
            <div className="col-md-2">
              <select
                className="form-select"
                aria-label={t('departments.person')}
                value={loanForm.userId}
                onChange={(e) => setLoanForm({ ...loanForm, userId: e.target.value })}
                required
              >
                <option value="">{t('departments.choosePerson')}</option>
                <PersonOptions people={people} />
              </select>
            </div>
            <div className="col-md-2">
              <select
                className="form-select"
                aria-label={t('orgManagement.loans.fromUnit')}
                value={loanForm.fromOrgUnitId}
                onChange={(e) => setLoanForm({ ...loanForm, fromOrgUnitId: e.target.value })}
                required
              >
                <option value="">{t('orgManagement.loans.fromUnitPlaceholder')}</option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-md-2">
              <select
                className="form-select"
                aria-label={t('orgManagement.loans.toUnit')}
                value={loanForm.toOrgUnitId}
                onChange={(e) => setLoanForm({ ...loanForm, toOrgUnitId: e.target.value })}
                required
              >
                <option value="">{t('orgManagement.loans.toUnitPlaceholder')}</option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-md-2">
              <input
                type="date"
                className="form-control"
                aria-label={t('orgManagement.loans.startDate')}
                value={loanForm.startDate}
                onChange={(e) => setLoanForm({ ...loanForm, startDate: e.target.value })}
                required
              />
            </div>
            <div className="col-md-2">
              <input
                type="date"
                className="form-control"
                aria-label={t('orgManagement.loans.endDate')}
                value={loanForm.endDate}
                onChange={(e) => setLoanForm({ ...loanForm, endDate: e.target.value })}
                required
              />
            </div>
            <div className="col-md-2">
              <button className="btn btn-primary w-100" disabled={busy}>
                {t('orgManagement.loans.requestLoan')}
              </button>
            </div>
            <div className="col-12">
              <input
                className="form-control"
                placeholder={t('orgManagement.loans.reasonPlaceholder')}
                value={loanForm.reason}
                onChange={(e) => setLoanForm({ ...loanForm, reason: e.target.value })}
              />
            </div>
          </form>
        )}

        {loans.length === 0 ? (
          <EmptyState
            icon="bi-arrow-left-right"
            title={t('orgManagement.loans.emptyTitle')}
            message={t('orgManagement.loans.emptyMessage')}
          />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">{t('orgManagement.loans.columns.user')}</th>
                <th scope="col">{t('orgManagement.loans.columns.fromTo')}</th>
                <th scope="col">{t('orgManagement.loans.columns.range')}</th>
                <th scope="col">{t('orgManagement.loans.columns.status')}</th>
                <th scope="col" className="text-end">{t('orgManagement.loans.columns.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {loans.map((l) => (
                <tr key={l.id}>
                  <td>{personName(people, l.userId)}</td>
                  <td>
                    {t('orgManagement.loans.fromToValue', { from: unitName(l.fromOrgUnitId), to: unitName(l.toOrgUnitId) })}
                  </td>
                  <td>
                    {t('common.timeRange', { start: l.startDate, end: l.endDate })}
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        l.status === 'approved'
                          ? 'bg-success'
                          : l.status === 'pending'
                            ? 'bg-warning'
                            : 'bg-secondary'
                      }`}
                    >
                      {t(`orgManagement.loans.status.${l.status}`)}
                    </span>
                  </td>
                  <td className="text-end">
                    {l.status === 'pending' && canDecide && (
                      <>
                        <button
                          className="btn btn-sm btn-outline-success me-1"
                          onClick={() => handleApproveLoan(l.id)}
                          disabled={busy}
                        >
                          {t('orgManagement.loans.approve')}
                        </button>
                        <button
                          className="btn btn-sm btn-outline-danger me-1"
                          onClick={() => handleRejectLoan(l.id)}
                          disabled={busy}
                        >
                          {t('orgManagement.loans.reject')}
                        </button>
                      </>
                    )}
                    {l.status === 'pending' && l.requestedBy === Number(user?.id) && (
                      <button
                        className="btn btn-sm btn-outline-secondary"
                        onClick={() => handleCancelLoan(l.id)}
                        disabled={busy}
                      >
                        {t('orgManagement.loans.cancel')}
                      </button>
                    )}
                    {l.status === 'approved' && l.endDate >= todayIso() && (canDecide || l.requestedBy === Number(user?.id)) && (
                      <button
                        className="btn btn-sm btn-outline-secondary"
                        onClick={() => handleCancelLoan(l.id)}
                        disabled={busy}
                      >
                        {t('orgManagement.loans.end')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

export default LoansTab;
