/**
 * ContractAssignments — who is on which contract, and since when.
 *
 * The whole history is shown, because last month's schedule is judged against
 * the limits that applied last month.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { assignEmploymentContractBody } from '@staff-scheduler/shared';
import ConfirmModal from '../../components/ConfirmModal';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { useContractMutations, useUserContractsQuery } from '../../hooks/useEmploymentContracts';
import { usePeopleQuery } from '../../hooks/useEmployees';
import type {
  AssignContractInput,
  ContractAssignment,
  EmploymentContract,
} from '../../services/employmentContractService';
import { todayIso } from '../../utils/format';
import LeaveEntitlements from './LeaveEntitlements';

interface FormProps {
  contracts: EmploymentContract[];
  history: ContractAssignment[];
  editing: ContractAssignment | null;
  busy: boolean;
  onSave: (period: AssignContractInput) => void;
  onCancel: () => void;
}

const AssignmentForm: React.FC<FormProps> = ({ contracts, history, editing, busy, onSave, onCancel }) => {
  const { t } = useTranslation();
  const { register, handleSubmit, control } = useForm<AssignContractInput>({
    resolver: zodResolver(assignEmploymentContractBody),
    defaultValues: {
      contractId: editing?.contractId,
      effectiveFrom: editing?.effectiveFrom ?? todayIso(),
      effectiveTo: editing?.effectiveTo ?? null,
    },
  });
  const [effectiveFrom, effectiveTo] = useWatch({ control, name: ['effectiveFrom', 'effectiveTo'] });
  const replaced = editing
    ? undefined
    : history.find((a) => a.effectiveTo === null && a.effectiveFrom < effectiveFrom);

  return (
    <form className="row g-2 align-items-end mb-3" onSubmit={handleSubmit(onSave)}>
      <div className="col-md-3">
        <label className="form-label" htmlFor="contract-choice">{t('admin.employmentContracts.assignment.contract')}</label>
        <select
          id="contract-choice"
          className="form-select"
          required
          {...register('contractId', { valueAsNumber: true })}
        >
          <option value="">{t('admin.employmentContracts.assignment.chooseContract')}</option>
          {contracts.filter((c) => c.isActive || c.id === editing?.contractId).map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      </div>
      <div className="col-auto">
        <label className="form-label" htmlFor="contract-from">{t('admin.employmentContracts.assignment.inForceFrom')}</label>
        <input id="contract-from" type="date" className="form-control" required {...register('effectiveFrom')} />
      </div>
      <div className="col-auto">
        <label className="form-label" htmlFor="contract-to">{t('admin.employmentContracts.assignment.until')}</label>
        {/* Empty means in force until something replaces it. */}
        <input
          id="contract-to"
          type="date"
          className="form-control"
          {...register('effectiveTo', { setValueAs: (value) => value || null })}
        />
      </div>
      <div className="col-auto">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {editing ? t('common.save') : t('admin.employmentContracts.assignment.assign')}
        </button>
        {editing && (
          <button type="button" className="btn btn-secondary ms-2" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        )}
      </div>
      {replaced && (
        <p className="col-12 mb-0" role="status">
          {t('admin.employmentContracts.assignment.replaces', {
            contract: replaced.contractName,
            date: effectiveFrom,
          })}
          {effectiveTo && ` ${t('admin.employmentContracts.assignment.noneAfter', { date: effectiveTo })}`}
        </p>
      )}
    </form>
  );
};

interface Props {
  contracts: EmploymentContract[];
}

const ContractAssignments: React.FC<Props> = ({ contracts }) => {
  const { t } = useTranslation();
  const { message, run } = useActionFeedback();
  const [personId, setPersonId] = useState<number | null>(null);
  const [editing, setEditing] = useState<ContractAssignment | null>(null);
  const [removing, setRemoving] = useState<ContractAssignment | null>(null);
  const people = usePeopleQuery();
  const history = useUserContractsQuery(personId);
  const { assign, correct, remove } = useContractMutations();

  const choosePerson = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setPersonId(Number(e.target.value) || null);
    setEditing(null);
  };

  const save = async (userId: number, period: AssignContractInput) => {
    const saved = await run(
      editing
        ? correct.mutateAsync({ userId, id: editing.id, ...period })
        : assign.mutateAsync({ userId, ...period })
    );
    if (saved) setEditing(null);
  };

  const confirmRemoval = async ({ userId, id }: ContractAssignment) => {
    setRemoving(null);
    setEditing(null);
    await run(remove.mutateAsync({ userId, id }));
  };

  return (
    <>
      <h2 className="h6">{t('admin.employmentContracts.assignment.title')}</h2>
      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}
      {people.isError && <ErrorAlert error={people.error} onRetry={people.refetch} />}
      <div className="row mb-3">
        <div className="col-md-3">
          <label className="form-label" htmlFor="contract-person">{t('admin.employmentContracts.assignment.person')}</label>
          <select id="contract-person" className="form-select" value={personId ?? ''} onChange={choosePerson}>
            <option value="">{t('admin.employmentContracts.assignment.choosePerson')}</option>
            {(people.data ?? []).map((e) => (
              <option key={e.id} value={e.id}>
                {[e.firstName, e.lastName].filter(Boolean).join(' ') || e.email}
              </option>
            ))}
          </select>
        </div>
      </div>

      {personId !== null && (
        <>
          <AssignmentForm
            // Starts again from the assignment being changed, or empty.
            key={`${personId}-${editing?.id}`}
            contracts={contracts}
            history={history.data ?? []}
            editing={editing}
            busy={assign.isPending || correct.isPending}
            onSave={(period) => save(personId, period)}
            onCancel={() => setEditing(null)}
          />
          <QueryState
            isLoading={history.isLoading}
            isError={history.isError}
            error={history.error}
            onRetry={history.refetch}
            isEmpty={(history.data?.length ?? 0) === 0}
            loadingMessage={t('admin.employmentContracts.history.loading')}
            empty={<p className="text-muted">{t('admin.employmentContracts.history.empty')}</p>}
          >
            <table className="table table-sm align-middle">
              <thead>
                <tr>
                  <th>{t('admin.employmentContracts.history.columns.contract')}</th>
                  <th>{t('admin.employmentContracts.history.columns.from')}</th>
                  <th>{t('admin.employmentContracts.history.columns.until')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(history.data ?? []).map((a) => (
                  <tr key={a.id}>
                    <td>{a.contractName}</td>
                    <td>{a.effectiveFrom}</td>
                    {/* Open-ended is not "no end date is known": it is in
                        force until something replaces it. */}
                    <td>{a.effectiveTo ?? <span className="text-muted">{t('admin.employmentContracts.history.stillInForce')}</span>}</td>
                    <td className="text-end">
                      <button type="button" className="btn btn-sm btn-outline-primary me-1" onClick={() => setEditing(a)}>
                        {t('common.edit')}
                      </button>
                      <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => setRemoving(a)}>
                        {t('common.delete')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </QueryState>
          <LeaveEntitlements key={personId} userId={personId} />
        </>
      )}

      {removing && (
        <ConfirmModal
          show
          title={t('admin.employmentContracts.removal.title')}
          message={t('admin.employmentContracts.removal.message', {
            contract: removing.contractName,
            date: removing.effectiveFrom,
          })}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => confirmRemoval(removing)}
          onCancel={() => setRemoving(null)}
        />
      )}
    </>
  );
};

export default ContractAssignments;
