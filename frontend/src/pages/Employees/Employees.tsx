/**
 * Employees Page Component for Staff Scheduler
 *
 * Comprehensive employee management interface providing CRUD operations,
 * search functionality, and detailed employee information display. Search,
 * department filter and paging are all done by the server.
 *
 * The row list (with per-row actions and the empty state) lives in
 * EmployeeTable; the create/edit form lives in EmployeeModal; the skills of a
 * person are edited in EmployeeSkillsModal, and the working-time limits in
 * EmployeeLimitsModal. This file owns
 * the filters, the query wiring, and the delete-confirm flow.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import { errorMessage } from '../../utils/notify';
import { CsvImportResult, Employee, Invited } from '../../types';
import type { CreateEmployeeData, UpdateEmployeeData } from '../../services/employeeService';
import ConfirmModal from '../../components/ConfirmModal';
import CsvImportNotice from '../../components/CsvImportNotice';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { useFreedShiftsText } from '../../hooks/useUserAccounts';
import ExportCsvLink from '../../components/ExportCsvLink';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import InvitationNotice from '../../components/InvitationNotice';
import Pagination from '../../components/Pagination';
import EmployeeTable from './EmployeeTable';
import EmployeeModal from './EmployeeModal';
import EmployeeSkillsModal from './EmployeeSkillsModal';
import ImportEmployeesModal from './ImportEmployeesModal';
import EmployeeLimitsModal from './EmployeeLimitsModal';
import {
  useEmployeesPage,
  useDepartmentsQuery,
  useDeleteEmployee,
  useSaveEmployee,
} from '../../hooks/useEmployees';

const PAGE_SIZE = 50;

/**
 * Employees page component providing complete employee management.
 *
 * Server state (the employee list, the department dropdown, and the
 * create/update/delete mutations) is owned by TanStack Query hooks
 * (`useEmployees`), so this component no longer hand-manages loading flags,
 * a debounce timer, or manual list reloads — a mutation invalidates the
 * employees cache and the list refreshes itself. Only genuinely local UI state
 * (search text, open modals, the delete-confirm dialog, one-off action errors)
 * lives here.
 *
 * @returns JSX element containing the employee management interface
 */
const Employees: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canManage = can(user, 'employee.manage');
  const canEditLimits = can(user, 'preferences.manage');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedDepartment, setSelectedDepartment] = useState('');
  const [page, setPage] = useState(1);
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [skillsEmployee, setSkillsEmployee] = useState<Employee | null>(null);
  const [limitsEmployee, setLimitsEmployee] = useState<Employee | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ open: boolean; employeeId: number | string | null }>({ open: false, employeeId: null });
  // Why a deletion was refused; the form shows the error of a save itself.
  const [actionError, setActionError] = useState<string | null>(null);
  const [saved, setSaved] = useState<(Employee & Invited) | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [imported, setImported] = useState<CsvImportResult>();

  // Debounced so typing doesn't fetch on every keystroke; the debounced value
  // feeds the query key, and TanStack Query does the rest.
  const debouncedSearch = useDebouncedValue(searchTerm, 300);

  const employeesQuery = useEmployeesPage({
    search: debouncedSearch || undefined,
    department: selectedDepartment || undefined,
    page,
    pageSize: PAGE_SIZE,
  });
  const departmentsQuery = useDepartmentsQuery();
  const deleteEmployee = useDeleteEmployee();
  const saveEmployee = useSaveEmployee();
  const freedShifts = useFreedShiftsText(confirmDelete.employeeId === null ? undefined : Number(confirmDelete.employeeId));

  const { employees, total } = employeesQuery.data ?? { employees: [], total: 0 };
  const departments = departmentsQuery.data ?? [];

  // A new filter starts from its first page.
  const applyFilters = (search: string, department: string) => {
    setSearchTerm(search);
    setSelectedDepartment(department);
    setPage(1);
  };

  const handleDeleteEmployee = (id: number | string) => {
    setConfirmDelete({ open: true, employeeId: id });
  };

  const executeDelete = async () => {
    if (confirmDelete.employeeId === null) return;
    const id = confirmDelete.employeeId;
    setConfirmDelete({ open: false, employeeId: null });
    setActionError(null);
    try {
      await deleteEmployee.mutateAsync(id);
    } catch (error) {
      setActionError(errorMessage(error, t('employees.deleteFailed')));
    }
  };

  const closeModal = () => {
    setShowAddModal(false);
    setEditingEmployee(null);
    saveEmployee.reset();
  };

  const handleSaveEmployee = async (data: CreateEmployeeData | UpdateEmployeeData) => {
    if (editingEmployee && !editingEmployee.id) {
      // Guard: leave modal open so the user can see the error message.
      setActionError(t('employees.missingIdError'));
      return;
    }
    try {
      const response = await saveEmployee.mutateAsync({
        id: editingEmployee ? editingEmployee.id!.toString() : undefined,
        data,
      });
      setSaved(response.data ?? null);
      closeModal();
      // The new person may sort onto any page: search for them so the row is visible.
      if (!editingEmployee) applyFilters(data.email ?? '', '');
    } catch {
      // The form stays open and shows `saveEmployee.error`.
    }
  };

  return (
    <div className="container-fluid py-4">
      {/* Header */}
      <div className="row mb-4">
        <div className="col">
          <div className="d-flex justify-content-between align-items-center">
            <div>
              <h1 className="h3 mb-0">{t('employees.title')}</h1>
              <p className="text-muted mb-0">
                {t('employees.subtitle')}
              </p>
            </div>
            <div className="d-flex gap-2">
            {/* The server applies the same search/department filters, so the
                file matches the table the user is looking at. */}
            <ExportCsvLink
              path="/employees/export"
              params={{ search: searchTerm, department: selectedDepartment }}
              disabled={employees.length === 0}
              className="btn btn-outline-secondary"
            />
            {canManage && (
              <button type="button" className="btn btn-outline-secondary" onClick={() => setShowImport(true)}>
                <i className="bi bi-upload me-1" aria-hidden="true"></i>
                {t('employees.import.open')}
              </button>
            )}
            {canManage && (
              <button
                className="btn btn-primary"
                onClick={() => setShowAddModal(true)}
              >
                <i className="bi bi-plus-lg me-2" aria-hidden="true"></i>
                {t('employees.addEmployee')}
              </button>
            )}
            </div>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="row mb-4">
        <div className="col-md-6">
          <div className="input-group">
            <span className="input-group-text">
              <i className="bi bi-search" aria-hidden="true"></i>
            </span>
            <input
              type="text"
              className="form-control"
              placeholder={t('employees.searchPlaceholder')}
              aria-label={t('employees.searchAriaLabel')}
              value={searchTerm}
              onChange={(e) => applyFilters(e.target.value, selectedDepartment)}
            />
          </div>
        </div>
        <div className="col-md-3">
          <select
            className="form-select"
            value={selectedDepartment}
            onChange={(e) => applyFilters(searchTerm, e.target.value)}
          >
            <option value="">{t('employees.allDepartments')}</option>
            {departments.map(dept => (
              <option key={dept.id} value={dept.id}>{dept.name}</option>
            ))}
          </select>
        </div>
        <div className="col-md-3">
          <div className="text-end">
            <small className="text-muted">
              {t('employees.countSummary', { filtered: employees.length, total })}
            </small>
          </div>
        </div>
      </div>

      {actionError && <ErrorAlert message={actionError} />}
      <InvitationNotice account={saved} />
      <CsvImportNotice result={imported} />

      {/* Employees Table */}
      <div className="card border-0 shadow-sm">
        <div className="card-body p-0">
          <QueryState
            isLoading={employeesQuery.isLoading}
            isError={employeesQuery.isError}
            error={employeesQuery.error}
            onRetry={() => employeesQuery.refetch()}
            loadingMessage={t('employees.loading')}
          >
            <EmployeeTable
              employees={employees}
              searchTerm={searchTerm}
              selectedDepartment={selectedDepartment}
              canManage={canManage}
              onEdit={setEditingEmployee}
              onEditSkills={setSkillsEmployee}
              onEditLimits={canEditLimits ? setLimitsEmployee : undefined}
              onDelete={handleDeleteEmployee}
              onAddFirst={() => setShowAddModal(true)}
            />
          </QueryState>
        </div>
        <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />
      </div>

      <ConfirmModal
        show={confirmDelete.open}
        title={t('employees.deleteModal.title')}
        message={`${t('employees.deleteModal.message')} ${freedShifts}`}
        confirmLabel={t('common.delete')}
        onConfirm={executeDelete}
        onCancel={() => setConfirmDelete({ open: false, employeeId: null })}
      />

      {(showAddModal || editingEmployee) && (
        <EmployeeModal
          editingEmployee={editingEmployee}
          departments={departments}
          error={saveEmployee.error}
          onClose={closeModal}
          onSubmit={handleSaveEmployee}
        />
      )}

      {showImport && (
        <ImportEmployeesModal
          onImported={(result) => {
            setImported(result);
            setShowImport(false);
          }}
          onClose={() => setShowImport(false)}
        />
      )}

      {skillsEmployee && (
        <EmployeeSkillsModal
          employee={skillsEmployee}
          canManage={canManage}
          onClose={() => setSkillsEmployee(null)}
        />
      )}

      {limitsEmployee && (
        <EmployeeLimitsModal employee={limitsEmployee} onClose={() => setLimitsEmployee(null)} />
      )}
    </div>
  );
};

export default Employees;
