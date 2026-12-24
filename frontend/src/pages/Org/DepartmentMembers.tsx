/**
 * DepartmentMembers — who belongs to a department, with add and remove.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Department, Employee } from '../../types';
import { useAddDepartmentMember, useRemoveDepartmentMember } from '../../hooks/useDepartments';
import { usePeopleQuery } from '../../hooks/useEmployees';
import EmptyState from '../../components/EmptyState';
import ErrorAlert from '../../components/ErrorAlert';
import PersonOptions from '../../components/PersonOptions';
import QueryState from '../../components/QueryState';

interface Props {
  department: Department;
  people: Employee[];
}

const DepartmentMembers: React.FC<Props> = ({ department, people }) => {
  const { t } = useTranslation();
  const membersQuery = usePeopleQuery({ departmentId: department.id });
  const members = membersQuery.data ?? [];
  const addMember = useAddDepartmentMember(department.id);
  const removeMember = useRemoveDepartmentMember(department.id);
  const [userId, setUserId] = useState('');
  const busy = addMember.isPending || removeMember.isPending;
  const error = addMember.error ?? removeMember.error;

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    removeMember.reset();
    addMember.mutate(Number(userId), { onSuccess: () => setUserId('') });
  };

  const handleRemove = (id: number) => {
    addMember.reset();
    removeMember.mutate(id);
  };

  return (
    <section className="card mt-3" aria-label={t('departments.membersOf', { name: department.name })}>
      <div className="card-body">
        <h2 className="h5">{t('departments.membersOf', { name: department.name })}</h2>
        {error && <ErrorAlert error={error} />}
        <QueryState
          isLoading={membersQuery.isLoading}
          isError={membersQuery.isError}
          error={membersQuery.error}
          onRetry={membersQuery.refetch}
        >
          <form className="row g-2 mb-3" onSubmit={handleAdd}>
            <div className="col-md-6">
              <select
                className="form-select"
                aria-label={t('departments.person')}
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
                required
              >
                <option value="">{t('departments.choosePerson')}</option>
                <PersonOptions people={people.filter((p) => !members.some((m) => m.id === p.id))} />
              </select>
            </div>
            <div className="col-auto">
              <button className="btn btn-primary" disabled={busy || userId === ''}>
                {t('departments.addMember')}
              </button>
            </div>
          </form>
          {members.length === 0 ? (
            <EmptyState
              icon="bi-people"
              title={t('departments.noMembersTitle')}
              message={t('departments.noMembersMessage')}
            />
          ) : (
            <ul className="list-group">
              {members.map((m) => (
                <li key={m.id} className="list-group-item d-flex justify-content-between align-items-center">
                  <span>
                    {m.firstName} {m.lastName}
                    {!m.isActive && (
                      <span className="badge bg-secondary ms-2">{t('departments.inactive')}</span>
                    )}
                  </span>
                  <button
                    className="btn btn-sm btn-outline-danger"
                    aria-label={t('departments.removeMember', { name: `${m.firstName} ${m.lastName}` })}
                    disabled={busy}
                    onClick={() => handleRemove(Number(m.id))}
                  >
                    {t('departments.remove')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </div>
    </section>
  );
};

export default DepartmentMembers;
