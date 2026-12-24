/**
 * DepartmentsTab — list, create, edit, staff and delete departments.
 *
 * Each control is shown to exactly those whom its endpoint accepts: full
 * administrators for every department, a department's own manager for that
 * department, and only administrators for deletion.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Department, OrgUnit } from '../../types';
import { useAuth } from '../../contexts/AuthContext';
import { useDeleteDepartment, useDepartmentsQuery } from '../../hooks/useDepartments';
import { usePeopleQuery } from '../../hooks/useEmployees';
import { ApiError } from '../../services/apiUtils';
import ConfirmModal from '../../components/ConfirmModal';
import EmptyState from '../../components/EmptyState';
import ErrorAlert from '../../components/ErrorAlert';
import QueryState from '../../components/QueryState';
import DepartmentMembers from './DepartmentMembers';
import DepartmentModal from './DepartmentModal';

/** Stands in for the department when the dialog creates one. */
const NEW_DEPARTMENT = 'new';

interface Props {
  units: OrgUnit[];
}

const DepartmentsTab: React.FC<Props> = ({ units }) => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const can = (code: string) => user?.permissions?.includes(code) ?? false;
  const isAdmin = can('settings.manage');
  const canListPeople = can('employee.read');
  const canManage = (d: Department) => isAdmin || (can('department.manage') && d.managerId === user?.id);
  // Without `settings.manage` the list holds only the caller's own departments,
  // so whoever created one there would never see it again.
  const canCreate = isAdmin && can('department.manage');

  const departmentsQuery = useDepartmentsQuery();
  const departments = (departmentsQuery.data ?? []).filter((d) => d.isActive);
  const peopleQuery = usePeopleQuery();
  const people = peopleQuery.data ?? [];
  const deleteDepartment = useDeleteDepartment();

  const [editing, setEditing] = useState<Department | typeof NEW_DEPARTMENT | null>(null);
  const [deleting, setDeleting] = useState<Department | null>(null);
  const [staffingId, setStaffingId] = useState<number | null>(null);
  const staffing = departments.find((d) => d.id === staffingId);
  const inUse = deleteDepartment.error instanceof ApiError && deleteDepartment.error.status === 409;

  return (
    <QueryState
      isLoading={departmentsQuery.isLoading || peopleQuery.isLoading}
      isError={departmentsQuery.isError}
      error={departmentsQuery.error}
      onRetry={departmentsQuery.refetch}
    >
      <div className="card">
        <div className="card-body">
          {deleteDepartment.isError && (
            <ErrorAlert message={inUse ? t('departments.inUse') : null} error={deleteDepartment.error} />
          )}
          {canCreate && (
            <div className="text-end mb-3">
              <button className="btn btn-primary" onClick={() => setEditing(NEW_DEPARTMENT)}>
                <i className="bi bi-plus-lg me-2" aria-hidden="true" />
                {t('departments.new')}
              </button>
            </div>
          )}
          {departments.length === 0 ? (
            <EmptyState
              icon="bi-building"
              title={t('departments.emptyTitle')}
              message={canCreate ? t('departments.emptyMessage') : t('departments.emptyMessageMember')}
            />
          ) : (
            <div className="table-responsive">
              <table className="table table-hover">
                <thead>
                  <tr>
                    <th scope="col">{t('departments.name')}</th>
                    <th scope="col">{t('departments.manager')}</th>
                    <th scope="col">{t('departments.orgUnit')}</th>
                    <th scope="col">{t('departments.members')}</th>
                    <th scope="col" className="text-end">{t('departments.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {departments.map((d) => (
                    <tr key={d.id}>
                      <td>
                        {d.name}
                        {d.description && <div className="text-muted small">{d.description}</div>}
                      </td>
                      <td>{d.managerName ?? '-'}</td>
                      <td>{units.find((u) => u.id === d.orgUnitId)?.name ?? '-'}</td>
                      <td>{d.employeeCount}</td>
                      <td className="text-end">
                        {canManage(d) && (
                          <>
                            {canListPeople && (
                              <button
                                className="btn btn-sm btn-outline-primary me-1"
                                onClick={() => setStaffingId(d.id)}
                              >
                                {t('departments.members')}
                              </button>
                            )}
                            <button className="btn btn-sm btn-outline-primary me-1" onClick={() => setEditing(d)}>
                              {t('common.edit')}
                            </button>
                          </>
                        )}
                        {isAdmin && (
                          <button
                            className="btn btn-sm btn-outline-danger"
                            onClick={() => setDeleting(d)}
                            disabled={deleteDepartment.isPending}
                          >
                            {t('common.delete')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {staffing && <DepartmentMembers key={staffing.id} department={staffing} people={people} />}
      {editing && (
        <DepartmentModal
          department={editing === NEW_DEPARTMENT ? undefined : editing}
          units={units}
          people={people}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmModal
        show={deleting !== null}
        title={t('departments.deleteTitle')}
        message={t('departments.deleteMessage', { name: deleting?.name })}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          deleteDepartment.mutate(deleting!.id);
          setDeleting(null);
        }}
        onCancel={() => setDeleting(null)}
      />
    </QueryState>
  );
};

export default DepartmentsTab;
