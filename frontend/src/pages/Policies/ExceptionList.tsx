/**
 * ExceptionList — Policy exception requests with create/approve/reject/cancel.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { ASSIGNMENT_POLICY_KEYS } from '@staff-scheduler/shared';
import type { Policy, PolicyExceptionRequest } from '../../services/policyService';
import EmptyState from '../../components/EmptyState';
import PersonOptions from '../../components/PersonOptions';
import ShiftSelect from '../../components/ShiftSelect';
import { usePeopleQuery } from '../../hooks/useEmployees';
import { formatDate, formatTime } from '../../utils/format';
import { policyKeyLabel, scopeLabel } from './policyLabels';

interface ExceptionFormState {
  policyId: string;
  shiftId: string;
  userId: string;
  reason: string;
}

interface Props {
  exceptions: PolicyExceptionRequest[];
  policies: Policy[];
  busy: boolean;
  canDecide: boolean;
  canNameOthers: boolean;
  currentUserId: string | number | undefined;
  exceptionForm: ExceptionFormState;
  onFormChange: (v: ExceptionFormState) => void;
  onCreateException: (e: React.FormEvent) => void;
  onApprove: (id: number) => void;
  onReject: (id: number) => void;
  onCancel: (id: number) => void;
}

/** A component of its own so that only callers who may name others load the list. */
const OtherPeople: React.FC<Pick<Props, 'currentUserId'>> = ({ currentUserId }) => {
  const { data: people = [], error } = usePeopleQuery();
  if (error) return <option disabled>{error.message}</option>;
  return <PersonOptions people={people.filter((p) => String(p.id) !== String(currentUserId))} />;
};

const ExceptionList: React.FC<Props> = ({
  exceptions,
  policies,
  busy,
  canDecide,
  canNameOthers,
  currentUserId,
  exceptionForm,
  onFormChange,
  onCreateException,
  onApprove,
  onReject,
  onCancel,
}) => {
  const { t } = useTranslation();
  const waivable = policies.filter((p) => p.isActive && ASSIGNMENT_POLICY_KEYS.some((key) => key === p.policyKey));
  const statusKeys: Record<string, string> = {
    approved: t('policies.exceptions.status.approved'),
    pending: t('policies.exceptions.status.pending'),
    rejected: t('policies.exceptions.status.rejected'),
    cancelled: t('policies.exceptions.status.cancelled'),
  };
  return (
  <div className="card">
    <div className="card-body">
      <form className="row g-2 mb-3" onSubmit={onCreateException}>
        <div className="col-md-3">
          <select
            className="form-select"
            aria-label={t('policies.exceptions.columns.policy')}
            value={exceptionForm.policyId}
            onChange={(e) => onFormChange({ ...exceptionForm, policyId: e.target.value })}
            required
          >
            <option value="">{t('policies.exceptions.form.pickPolicy')}</option>
            {waivable.map((p) => (
              <option key={p.id} value={p.id}>
                {policyKeyLabel(t, p.policyKey)} ({scopeLabel(t, p)}, {t('policies.exceptions.form.owner', { name: p.imposedByName })})
              </option>
            ))}
          </select>
        </div>
        <div className="col-md-2">
          <select
            className="form-select"
            aria-label={t('policies.exceptions.columns.person')}
            value={exceptionForm.userId}
            onChange={(e) => onFormChange({ ...exceptionForm, userId: e.target.value })}
          >
            <option value="">{t('policies.exceptions.form.myself')}</option>
            {canNameOthers && <OtherPeople currentUserId={currentUserId} />}
          </select>
        </div>
        <div className="col-md-4">
          <ShiftSelect
            value={exceptionForm.shiftId}
            onChange={(shiftId) => onFormChange({ ...exceptionForm, shiftId })}
          />
        </div>
        <div className="col-md-2">
          <input
            className="form-control"
            placeholder={t('policies.exceptions.form.reasonPlaceholder')}
            value={exceptionForm.reason}
            onChange={(e) => onFormChange({ ...exceptionForm, reason: e.target.value })}
          />
        </div>
        <div className="col-md-1">
          <button className="btn btn-primary w-100" disabled={busy}>
            {t('policies.exceptions.form.request')}
          </button>
        </div>
      </form>

      {exceptions.length === 0 ? (
        <EmptyState
          icon="bi-file-earmark-break"
          title={t('policies.exceptions.empty.title')}
          message={t('policies.exceptions.empty.message')}
        />
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">{t('policies.exceptions.columns.policy')}</th>
              <th scope="col">{t('policies.exceptions.columns.target')}</th>
              <th scope="col">{t('policies.exceptions.columns.person')}</th>
              <th scope="col">{t('policies.exceptions.columns.requestedBy')}</th>
              <th scope="col">{t('policies.exceptions.columns.status')}</th>
              <th scope="col" className="text-end">{t('policies.exceptions.columns.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {exceptions.map((e) => (
              <tr key={e.id}>
                <td>{policyKeyLabel(t, e.policyKey)}</td>
                <td>
                  {e.shift
                    ? t('shiftSwaps.shiftOptionLabel', {
                        shift: `${formatDate(e.shift.date)} ${t('common.timeRange', {
                          start: formatTime(e.shift.startTime),
                          end: formatTime(e.shift.endTime),
                        })}`,
                        department: e.shift.departmentName,
                      })
                    : t('common.emptyValue')}
                </td>
                <td>{e.userName ?? t('common.emptyValue')}</td>
                <td>{e.requestedByName}</td>
                <td>
                  <span
                    className={`badge ${
                      e.status === 'approved'
                        ? 'bg-success'
                        : e.status === 'pending'
                          ? 'bg-warning'
                          : 'bg-secondary'
                    }`}
                  >
                    {statusKeys[e.status] ?? e.status}
                  </span>
                </td>
                <td className="text-end">
                  {e.status === 'pending' && canDecide && (
                    <>
                      <button
                        className="btn btn-sm btn-outline-success me-1"
                        onClick={() => onApprove(e.id)}
                        disabled={busy}
                      >
                        {t('policies.exceptions.approve')}
                      </button>
                      <button
                        className="btn btn-sm btn-outline-danger me-1"
                        onClick={() => onReject(e.id)}
                        disabled={busy}
                      >
                        {t('policies.exceptions.reject')}
                      </button>
                    </>
                  )}
                  {e.status === 'pending' && e.requestedByUserId === currentUserId && (
                    <button
                      className="btn btn-sm btn-outline-secondary"
                      onClick={() => onCancel(e.id)}
                      disabled={busy}
                    >
                      {t('policies.exceptions.cancel')}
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

export default ExceptionList;
