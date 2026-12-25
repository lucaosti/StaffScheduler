/**
 * Shifts Page Component for Staff Scheduler
 *
 * Lists shifts and allows creating / editing / deleting individual shifts
 * tied to an existing schedule and department.
 *
 * The form posts a payload aligned with the backend `CreateShiftRequest`
 * (scheduleId + departmentId + date + start/end times + min/max staff).
 *
 * @author Luca Ostinelli
 */

import React, { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import type { RequiredSkill } from '@staff-scheduler/shared';
import { Shift } from '../../types';
import { ApiError } from '../../services/apiUtils';
import ShiftTable from '../Shifts/ShiftTable';
import ShiftModal from '../Shifts/ShiftModal';
import ConfirmModal from '../../components/ConfirmModal';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import { useShift, useShiftsPageData, useDeleteShift, useSaveShift } from '../../hooks/useShifts';
import { useFinishedOptimizationRefresh } from '../../hooks/useSchedulePage';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import ShiftStaffingModal from '../Assignments/ShiftStaffingModal';
import ExportCsvLink from '../../components/ExportCsvLink';
import DateRangeFields, { type DateRange } from '../../components/DateRangeFields';
import { todayIso } from '../../utils/format';

interface ConfirmState {
  show: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
}

const Shifts: React.FC = () => {
  const { t } = useTranslation();
  // A Generate abandoned on the Schedule page changes these shifts' staffing
  // when it finishes; refresh once it has (#844 re-review).
  useFinishedOptimizationRefresh();
  const { user } = useAuth();
  // Assigning people is `assignment.manage`; editing the shift itself is not.
  // The menu entry is omitted without it rather than shown and refused.
  const canAssign = can(user, 'assignment.manage');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedDepartment, setSelectedDepartment] = useState('');
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingShift, setEditingShift] = useState<Shift | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [debouncedSearch, setDebouncedSearch] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchTerm);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  // In the address, so a notice about an open shift can link to its staffing.
  const [searchParams, setSearchParams] = useSearchParams();
  const [confirm, setConfirm] = useState<ConfirmState>({
    show: false,
    title: '',
    message: '',
    onConfirm: () => undefined,
  });

  // Server state via TanStack Query; mutations invalidate the page data so the
  // table refreshes itself after create/update/delete.
  // The next four weeks, until the person asks for other dates.
  const [range, setRange] = useState<DateRange>({ startDate: todayIso(), endDate: todayIso(27) });
  const shiftsQuery = useShiftsPageData(range);
  const deleteShift = useDeleteShift();
  const saveShift = useSaveShift();

  const shifts = useMemo(() => shiftsQuery.data?.shifts ?? [], [shiftsQuery.data]);
  // Read on its own: a link may name a shift outside the dates on the page.
  const staffingQuery = useShift((canAssign && searchParams.get('staff')) || undefined);
  const staffingShift = staffingQuery.data;
  const schedules = shiftsQuery.data?.schedules ?? [];
  const openSchedules = schedules.filter((schedule) => schedule.status !== 'archived');
  const archivedIds = new Set(schedules.filter((schedule) => schedule.status === 'archived').map((schedule) => schedule.id));
  const departments = useMemo(() => shiftsQuery.data?.departments ?? [], [shiftsQuery.data]);
  const submitting = saveShift.isPending;

  const departmentNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const d of departments) map.set(d.id, d.name);
    return map;
  }, [departments]);

  const handleCancelShift = (shift: Shift) => {
    setConfirm({
      show: true,
      title: t('shifts.cancelShift.title'),
      message: t('shifts.cancelShift.message'),
      confirmLabel: t('shifts.cancelShift.title'),
      cancelLabel: t('shifts.cancelShift.keep'),
      onConfirm: async () => {
        setConfirm((prev) => ({ ...prev, show: false }));
        try {
          await saveShift.mutateAsync({ id: shift.id, data: { status: 'cancelled' } });
          setInfo(t('shifts.cancelled'));
        } catch (err) {
          setError(err instanceof ApiError ? err.message : t('shifts.cancelFailed'));
        }
      },
    });
  };

  const handleDeleteShift = (shiftId: string | number) => {
    setConfirm({
      show: true,
      title: t('shifts.deleteShift.title'),
      message: t('shifts.deleteShift.message'),
      onConfirm: async () => {
        setConfirm((prev) => ({ ...prev, show: false }));
        try {
          await deleteShift.mutateAsync(shiftId);
          setInfo(t('shifts.deleted'));
        } catch (err) {
          const message = err instanceof ApiError ? err.message : t('shifts.deleteFailed');
          setError(message);
        }
      },
    });
  };

  const filteredShifts = useMemo(() => shifts.filter((shift) => {
    const matchesSearch =
      !debouncedSearch ||
      (shift.departmentName || '')
        .toLowerCase()
        .includes(debouncedSearch.toLowerCase()) ||
      (shift.notes && shift.notes.toLowerCase().includes(debouncedSearch.toLowerCase()));

    const matchesDepartment =
      !selectedDepartment ||
      String(shift.departmentId) === selectedDepartment ||
      shift.departmentName === selectedDepartment;

    return matchesSearch && matchesDepartment;
  }), [shifts, debouncedSearch, selectedDepartment]);

  const handleSubmitShift = async (event: React.FormEvent<HTMLFormElement>, requiredSkills?: RequiredSkill[]) => {
    event.preventDefault();
    setFormError(null);
    const formData = new FormData(event.currentTarget);

    const scheduleIdRaw = formData.get('scheduleId') as string;
    const departmentIdRaw = formData.get('departmentId') as string;
    const templateIdRaw = formData.get('templateId') as string;
    const date = formData.get('date') as string;
    const startTime = formData.get('startTime') as string;
    const endTime = formData.get('endTime') as string;
    const minStaffRaw = formData.get('minStaff') as string;
    const maxStaffRaw = formData.get('maxStaff') as string;
    const notes = (formData.get('notes') as string)?.trim();

    // A shift keeps its schedule and department for life, so the edit form
    // shows them disabled and FormData does not carry them.
    const placed = editingShift || (scheduleIdRaw && departmentIdRaw);
    if (!placed || !date || !startTime || !endTime || !minStaffRaw) {
      setFormError(t('shifts.form.validationMessage'));
      return;
    }

    const fields = {
      date,
      startTime,
      endTime,
      breakMinutes: Number(formData.get('breakMinutes')),
      minStaff: Number(minStaffRaw),
      maxStaff: maxStaffRaw ? Number(maxStaffRaw) : Number(minStaffRaw),
      requiredSkills,
    };

    if (editingShift && !editingShift.id) {
      setFormError(t('shifts.missingIdError'));
      return;
    }
    try {
      await saveShift.mutateAsync(
        editingShift
          ? { id: editingShift.id, data: { ...fields, notes: notes || null } }
          : {
              data: {
                ...fields,
                scheduleId: Number(scheduleIdRaw),
                departmentId: Number(departmentIdRaw),
                templateId: Number(templateIdRaw) || undefined,
                notes: notes || undefined,
              },
            }
      );
      setInfo(editingShift ? t('shifts.updated') : t('shifts.created'));
      setShowAddModal(false);
      setEditingShift(null);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : t('shifts.saveFailed');
      setFormError(message);
    }
  };

  return (
    <div className="container-fluid py-4">
      <div className="row mb-4">
        <div className="col">
          <div className="d-flex justify-content-between align-items-center">
            <div>
              <h1 className="h3 mb-0">{t('shifts.title')}</h1>
              <p className="text-muted mb-0">
                {t('shifts.subtitle')}
              </p>
            </div>
            <div className="d-flex gap-2">
            <ExportCsvLink
              path="/shifts/export"
              params={{ ...range, departmentId: selectedDepartment }}
              disabled={filteredShifts.length === 0}
              className="btn btn-outline-secondary"
            />
            <button
              className="btn btn-primary"
              type="button"
              disabled={openSchedules.length === 0}
              onClick={() => {
                setFormError(null);
                setEditingShift(null);
                setShowAddModal(true);
              }}
            >
              <i className="bi bi-plus-lg me-2" aria-hidden="true"></i>
              {t('shifts.addNewShift')}
            </button>
            </div>
          </div>
        </div>
      </div>

      <div className="mb-3">
        <DateRangeFields value={range} onChange={setRange} />
      </div>
      <div className="row mb-4">
        <div className="col-md-6">
          <div className="input-group">
            <span className="input-group-text">
              <i className="bi bi-search" aria-hidden="true"></i>
            </span>
            <input
              type="text"
              className="form-control"
              placeholder={t('shifts.searchPlaceholder')}
              aria-label={t('shifts.searchAriaLabel')}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
        </div>
        <div className="col-md-3">
          <select
            className="form-select"
            value={selectedDepartment}
            onChange={(e) => setSelectedDepartment(e.target.value)}
          >
            <option value="">{t('shifts.allDepartments')}</option>
            {departments.map((d) => (
              <option key={d.id} value={String(d.id)}>
                {d.name}
              </option>
            ))}
          </select>
        </div>
        <div className="col-md-3">
          <div className="text-muted">
            {filteredShifts.length === 1
              ? t('shifts.totalSingular', { count: filteredShifts.length })
              : t('shifts.totalPlural', { count: filteredShifts.length })}
          </div>
        </div>
      </div>

      {error && <ErrorAlert message={error} />}
      {staffingQuery.isError && <ErrorAlert error={staffingQuery.error} onRetry={staffingQuery.refetch} />}
      {info && (
        <div className="alert alert-success" role="alert">
          <i className="bi bi-check-circle me-2" aria-hidden="true"></i>
          {info}
        </div>
      )}

      <QueryState
        isLoading={shiftsQuery.isLoading}
        isError={shiftsQuery.isError}
        error={shiftsQuery.error instanceof ApiError ? shiftsQuery.error.message : shiftsQuery.error}
        onRetry={() => shiftsQuery.refetch()}
        loadingMessage={t('shifts.loading')}
      >
        <ShiftTable
          shifts={filteredShifts}
          departmentNameById={departmentNameById}
          searchTerm={searchTerm}
          archivedScheduleIds={archivedIds}
          onEdit={(shift) => {
            setFormError(null);
            setEditingShift(shift);
            setShowAddModal(true);
          }}
          onManageStaff={canAssign ? (shift) => setSearchParams({ staff: String(shift.id) }) : undefined}
          onCancel={handleCancelShift}
          onDelete={handleDeleteShift}
          onAddNew={() => {
            setFormError(null);
            setEditingShift(null);
            setShowAddModal(true);
          }}
          hasSchedules={openSchedules.length > 0}
        />
      </QueryState>

      {(showAddModal || editingShift) && (
        <ShiftModal
          key={editingShift?.id}
          editingShift={editingShift}
          schedules={openSchedules}
          submitting={submitting}
          formError={formError}
          onClose={() => {
            setShowAddModal(false);
            setEditingShift(null);
          }}
          onSubmit={handleSubmitShift}
        />
      )}

      {staffingShift && (
        <ShiftStaffingModal
          shift={staffingShift}
          canManage={!archivedIds.has(Number(staffingShift.scheduleId)) && staffingShift.status !== 'cancelled'}
          onClose={() => setSearchParams({})}
        />
      )}

      <ConfirmModal
        show={confirm.show}
        title={confirm.title}
        message={confirm.message}
        confirmLabel={confirm.confirmLabel}
        cancelLabel={confirm.cancelLabel}
        onConfirm={confirm.onConfirm}
        onCancel={() => setConfirm((prev) => ({ ...prev, show: false }))}
      />
    </div>
  );
};

export default Shifts;
