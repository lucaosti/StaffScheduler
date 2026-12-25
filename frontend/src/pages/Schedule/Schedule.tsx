/**
 * Schedule Page Component for Staff Scheduler
 *
 * Provides a real end-to-end flow for managing schedules:
 * - List existing schedules (with status badges).
 * - Create a new schedule (name + date range + department).
 * - Generate optimized assignments for a selected schedule.
 * - Publish / archive an existing schedule.
 *
 * The week/month grid rendering lives in WeekView/MonthView, the generate form
 * in GenerateScheduleModal (mirroring CreateScheduleModal), and the
 * create/generate/publish/archive flows in useScheduleActions — this file is
 * left with the calendar data wiring and the page layout.
 *
 * Errors are surfaced in an inline alert and modal-level alert (no silent failures).
 *
 * @author Luca Ostinelli
 */

import React, { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import { useReloadSchedules, useSchedulesQuery, useScheduleShifts, type ScheduleShift } from '../../hooks/useSchedulePage';
import { useShiftsInRange } from '../../hooks/useShifts';
import { useAssignmentsQuery } from '../../hooks/useAssignments';
import { useDepartmentFilter } from '../../hooks/useDepartments';
import { useEmployeesPage } from '../../hooks/useEmployees';
import { useHolidaysByDay } from '../../hooks/useOrg';
import ScheduleList from '../Schedule/ScheduleList';
import FillFromTemplateModal from '../Schedule/FillFromTemplateModal';
import CreateScheduleModal from '../Schedule/CreateScheduleModal';
import GenerateScheduleModal from '../Schedule/GenerateScheduleModal';
import ImportShiftsModal from '../Schedule/ImportShiftsModal';
import ReplanReviewModal from '../Schedule/ReplanReviewModal';
import WeekView from '../Schedule/WeekView';
import MonthView from '../Schedule/MonthView';
import ShiftStaffingModal from '../Assignments/ShiftStaffingModal';
import StatsBadge from '../Schedule/StatsBadge';
import { useScheduleActions } from '../Schedule/useScheduleActions';
import CsvImportNotice from '../../components/CsvImportNotice';
import DepartmentFilter, { ChooseDepartment } from '../../components/DepartmentFilter';
import Pagination from '../../components/Pagination';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import type { CsvImportResult, Schedule as ScheduleType } from '../../types';
import { toLocalDateString } from '../../utils/format';
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport';

const PAGE_SIZE = 50;
const NO_SCHEDULES: ScheduleType[] = [];

/** The day before `date` and the seven days of the week it falls in, Sunday first. */
const weekWithEve = (date: Date): Date[] =>
  Array.from({ length: 8 }, (_, i) => {
    const day = new Date(date);
    day.setDate(date.getDate() - date.getDay() - 1 + i);
    return day;
  });

const Schedule: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canManage = can(user, 'schedule.manage');
  const canGenerate = can(user, 'schedule.optimize');
  const canPublish = can(user, 'schedule.publish');
  const canFill = can(user, 'shift.manage');
  const canAssign = can(user, 'assignment.manage');
  // The review lists the proposals (optimize) and the live assignments, and ends in a decision (publish).
  const canReviewReplan = canGenerate && canPublish && canAssign;
  // A week/month grid with a column per day genuinely cannot be reflowed into
  // something usable at phone width by CSS alone — the columns themselves
  // have to go. Below the breakpoint, both views render the same underlying
  // data as a day-by-day agenda list instead (see WeekView/MonthView).
  const isNarrow = useIsNarrowViewport();
  const reload = useReloadSchedules();
  const filter = useDepartmentFilter();
  const { departmentId } = filter;

  const actions = useScheduleActions();

  const [selectedWeek, setSelectedWeek] = useState<Date>(new Date());
  const [viewMode, setViewMode] = useState<'week' | 'month'>('week');
  const [staffingShift, setStaffingShift] = useState<ScheduleShift | null>(null);
  const [page, setPage] = useState(1);
  const [showImport, setShowImport] = useState(false);
  const [imported, setImported] = useState<CsvImportResult>();

  const holidays = useHolidaysByDay(
    can(user, 'org_unit.read') && filter.canRead
      ? filter.departments
          .filter((d) => departmentId === undefined || d.id === departmentId)
          .flatMap((d) => d.orgUnitId ?? [])
      : []
  );
  const holidayOn = (date: Date) => Array.from(holidays.byDay.get(toLocalDateString(date)) ?? []).join(', ');

  const formatDate = (date: Date) =>
    date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

  // Defined outside the JSX tree (like `formatDate` above) rather than
  // called inline with its options object literal in the JSX expression:
  // the i18next-literal-string lint rule walks every descendant of a JSX
  // element, including nested call arguments, so an options object placed
  // directly in the markup gets flagged as untranslated prose even though
  // 'long'/'numeric' are `Intl` format tokens, not user-facing copy.
  const formatMonthHeading = (date: Date) =>
    date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  const [eve, ...weekDates] = weekWithEve(selectedWeek);
  const eveKey = toLocalDateString(eve);
  const weekStartKey = toLocalDateString(weekDates[0]);
  const weekEndKey = toLocalDateString(weekDates[6]);

  const weekSchedules = useSchedulesQuery(
    { startDate: eveKey, endDate: weekEndKey, departmentId },
    filter.canRead && viewMode === 'week'
  );
  const weekQuery = useScheduleShifts(weekSchedules.data?.schedules ?? NO_SCHEDULES);

  // The visible week's shifts, each with the day it is shown under: the day it
  // starts, or the first of the week when it runs over from the night before.
  const weekShifts = useMemo(
    () =>
      weekQuery.shifts
        .map((shift) => {
          const runsOver = shift.endTime < shift.startTime && shift.endTime !== '00:00:00';
          return { shift, day: shift.date === eveKey && runsOver ? weekStartKey : shift.date };
        })
        .filter(({ day }) => day >= weekStartKey && day <= weekEndKey)
        .sort((a, b) => `${a.day}${a.shift.startTime}`.localeCompare(`${b.day}${b.shift.startTime}`)),
    [weekQuery.shifts, eveKey, weekStartKey, weekEndKey]
  );

  const navigateWeek = (direction: 'prev' | 'next') => {
    const newDate = new Date(selectedWeek);
    if (viewMode === 'month') {
      newDate.setMonth(newDate.getMonth() + (direction === 'next' ? 1 : -1));
    } else {
      newDate.setDate(newDate.getDate() + (direction === 'next' ? 7 : -7));
    }
    setSelectedWeek(newDate);
  };

  // 6-week (42-cell) grid covering the selected month, padded with the tail
  // of the previous month and the head of the next so every row is full.
  const monthGridDates = useMemo(() => {
    const first = new Date(selectedWeek.getFullYear(), selectedWeek.getMonth(), 1);
    const gridStart = new Date(first);
    gridStart.setDate(gridStart.getDate() - first.getDay());
    const dates: Date[] = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(gridStart);
      d.setDate(gridStart.getDate() + i);
      dates.push(d);
    }
    return dates;
  }, [selectedWeek]);

  const monthQuery = useShiftsInRange(
    {
      startDate: toLocalDateString(monthGridDates[0]),
      endDate: toLocalDateString(monthGridDates[monthGridDates.length - 1]),
      departmentId,
    },
    filter.canRead && viewMode === 'month'
  );
  const monthShifts = useMemo(() => monthQuery.data ?? [], [monthQuery.data]);
  const monthLoading = monthQuery.isFetching;

  const shiftsByDate = useMemo(() => {
    const index = new Map<string, typeof monthShifts>();
    for (const shift of monthShifts) {
      const dateStr = toLocalDateString(shift.date);
      const bucket = index.get(dateStr);
      if (bucket) bucket.push(shift);
      else index.set(dateStr, [shift]);
    }
    return index;
  }, [monthShifts]);

  const shownShifts = viewMode === 'week' ? weekShifts.map(({ shift }) => shift) : monthShifts;
  const todayKey = toLocalDateString(new Date());

  // Those not over yet: what can still be generated, filled and staffed.
  const upcomingSchedules = useSchedulesQuery({ startDate: todayKey, departmentId }, filter.canRead);
  const openSchedules = (upcomingSchedules.data?.schedules ?? NO_SCHEDULES).filter((s) => s.status !== 'archived');
  const listQuery = useSchedulesQuery({ departmentId, page, pageSize: PAGE_SIZE });
  const listed = listQuery.data?.schedules ?? NO_SCHEDULES;
  // A card may ask to generate a schedule that is over.
  const finished = listed.filter(
    (s) => String(s.id) === String(actions.selectedScheduleId) && !openSchedules.some((open) => open.id === s.id)
  );
  const headcount = useEmployeesPage({ page: 1, pageSize: 1 });

  // Read from the live shifts rather than kept from the last generation, so the
  // list survives a reload and loses each shift as soon as it is staffed.
  const upcomingQuery = useScheduleShifts(openSchedules);
  const upcomingShifts = upcomingQuery.shifts.filter((s) => s.date >= todayKey && s.status !== 'cancelled');
  const shortShifts = upcomingShifts.filter((s) => s.assignedStaff < s.minStaff);

  // A skill can end, or be asked for, after the person was put on the shift (#1231).
  const unskilledQuery = useAssignmentsQuery({ startDate: todayKey, lacksSkill: 'true' }, canAssign && filter.canRead);
  const unskilledIds = new Set(unskilledQuery.data?.map((a) => a.id));
  const unskilledShifts = upcomingShifts.map((s) => ({
    ...s,
    assignments: s.assignments.filter((a) => unskilledIds.has(a.id)),
  }));

  return (
    <div className="container-fluid py-4 schedule-page">
      <QueryState
        isLoading={filter.query.isLoading}
        isError={filter.query.isError}
        error={filter.query.error}
        onRetry={filter.query.refetch}
        loadingMessage={t('schedule.loadingData')}
      >
      <div className="row mb-4">
        <div className="col">
          <div className="d-flex flex-column flex-sm-row justify-content-between align-items-start align-items-sm-center gap-2">
            <div>
              <h1 className="h3 mb-0">{t('schedule.title')}</h1>
              <p className="text-muted mb-0">{t('schedule.subtitle')}</p>
            </div>
            <div className="d-flex flex-wrap gap-2">
              {canManage && (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={actions.openCreateModal}
                  data-testid="open-create-schedule"
                >
                  <i className="bi bi-plus-lg me-2" aria-hidden="true"></i>
                  {t('schedule.newSchedule')}
                </button>
              )}
              {canGenerate && (
                <button
                  className="btn btn-success"
                  type="button"
                  disabled={openSchedules.length === 0}
                  onClick={() => actions.openGenerateModal(openSchedules[0]?.id ?? null)}
                >
                  <i className="bi bi-magic me-2" aria-hidden="true"></i>
                  {t('schedule.generate')}
                </button>
              )}
              {canFill && (
                <button
                  className="btn btn-outline-secondary"
                  type="button"
                  disabled={openSchedules.length === 0}
                  onClick={() => setShowImport(true)}
                >
                  <i className="bi bi-upload me-2" aria-hidden="true"></i>
                  {t('schedule.importShifts')}
                </button>
              )}
              <div className="btn-group" role="group">
                <button
                  type="button"
                  className={`btn ${viewMode === 'week' ? 'btn-primary' : 'btn-outline-primary'}`}
                  aria-label={t('schedule.weekViewAriaLabel')}
                  onClick={() => setViewMode('week')}
                >
                  {t('schedule.week')}
                </button>
                <button
                  type="button"
                  className={`btn ${viewMode === 'month' ? 'btn-primary' : 'btn-outline-primary'}`}
                  aria-label={t('schedule.monthViewAriaLabel')}
                  onClick={() => setViewMode('month')}
                >
                  {t('schedule.month')}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="row mb-4">
        <div className="col-md-6">
          <div className="d-flex flex-wrap align-items-center gap-3">
            <button
              className="btn btn-outline-secondary"
              type="button"
              onClick={() => navigateWeek('prev')}
              aria-label={t(viewMode === 'week' ? 'schedule.previousWeek' : 'schedule.previousMonth')}
            >
              <i className="bi bi-chevron-left" aria-hidden="true"></i>
            </button>
            <h5 className="mb-0">
              {viewMode === 'week'
                ? t('schedule.weekOf', { date: weekDates[0].toLocaleDateString(undefined) })
                : formatMonthHeading(selectedWeek)}
            </h5>
            <button
              className="btn btn-outline-secondary"
              type="button"
              onClick={() => navigateWeek('next')}
              aria-label={t(viewMode === 'week' ? 'schedule.nextWeek' : 'schedule.nextMonth')}
            >
              <i className="bi bi-chevron-right" aria-hidden="true"></i>
            </button>
          </div>
        </div>
        <div className="col-md-3">
          <DepartmentFilter filter={filter} onChange={() => setPage(1)} />
        </div>
        <div className="col-md-3">
          {filter.canRead && headcount.data && (
            <StatsBadge
              shiftCount={shownShifts.filter((s) => s.status !== 'cancelled').length}
              employeeCount={headcount.data.total}
            />
          )}
        </div>
      </div>

      {actions.error && <ErrorAlert message={actions.error} />}
      {headcount.isError && <ErrorAlert error={headcount.error} onRetry={headcount.refetch} />}
      {holidays.error && <ErrorAlert error={holidays.error} />}
      {actions.info && (
        <div className="alert alert-success" role="alert">
          <i className="bi bi-check-circle me-2" aria-hidden="true"></i>
          {actions.info}
        </div>
      )}

      <CsvImportNotice result={imported} />

      {filter.mustChoose && <ChooseDepartment />}

      {filter.canRead && viewMode === 'week' && (
        <QueryState
          isLoading={weekSchedules.isLoading || weekQuery.isLoading}
          isError={Boolean(weekSchedules.error ?? weekQuery.error)}
          error={weekSchedules.error ?? weekQuery.error}
          onRetry={reload}
          loadingMessage={t('common.loading')}
        >
          <WeekView
            isNarrow={isNarrow}
            weekDates={weekDates}
            weekShifts={weekShifts}
            onAssign={canAssign ? setStaffingShift : undefined}
            formatDate={formatDate}
            holidayOn={holidayOn}
          />
        </QueryState>
      )}

      {filter.canRead && viewMode === 'month' && (
        <QueryState
          isLoading={monthQuery.isLoading}
          isError={monthQuery.isError}
          error={monthQuery.error}
          onRetry={monthQuery.refetch}
        >
          <MonthView
            isNarrow={isNarrow}
            monthLoading={monthLoading}
            monthGridDates={monthGridDates}
            shiftsByDate={shiftsByDate}
            selectedMonth={selectedWeek}
            todayKey={todayKey}
            formatDate={formatDate}
            holidayOn={holidayOn}
          />
        </QueryState>
      )}

      <div className="row mt-4">
        <div className="col-12">
          <h5 className="mb-3">{t('schedule.recentSchedules')}</h5>
          {(upcomingSchedules.error ?? upcomingQuery.error) && (
            <ErrorAlert message={t('schedule.shortShifts.loadFailed')} onRetry={reload} />
          )}
          {unskilledQuery.error && (
            <ErrorAlert message={t('schedule.unskilled.loadFailed')} onRetry={unskilledQuery.refetch} />
          )}
          <QueryState
            isLoading={listQuery.isLoading}
            isError={listQuery.isError}
            error={listQuery.error}
            onRetry={listQuery.refetch}
            loadingMessage={t('schedule.loadingData')}
          >
            <ScheduleList
              schedules={listed}
              onFillFromTemplate={canFill ? actions.openFillModal : undefined}
              shortShifts={shortShifts}
              unskilledShifts={unskilledShifts}
              canAssign={canAssign}
              showSoftRules={canGenerate}
              onGenerate={canGenerate ? (schedule) => actions.openGenerateModal(schedule.id) : undefined}
              onReviewReplan={canReviewReplan ? actions.openReplanReview : undefined}
              onPublish={canPublish ? actions.handlePublish : undefined}
              onArchive={canManage ? actions.handleArchive : undefined}
              onEdit={canManage ? actions.openEditModal : undefined}
              onDuplicate={canManage ? actions.openDuplicateModal : undefined}
              onDelete={canManage ? actions.handleDelete : undefined}
              onCreateNew={canManage ? actions.openCreateModal : undefined}
            />
            <Pagination page={page} pageSize={PAGE_SIZE} total={listQuery.data?.total ?? 0} onChange={setPage} />
          </QueryState>
        </div>
      </div>

      {staffingShift && (
        <ShiftStaffingModal
          shift={staffingShift}
          canManage={(weekSchedules.data?.schedules ?? NO_SCHEDULES).some(
            (s) => s.id === staffingShift.scheduleId && s.status !== 'archived'
          )}
          onClose={() => setStaffingShift(null)}
        />
      )}

      <CreateScheduleModal
        show={actions.showCreateModal}
        source={actions.source}
        departments={filter.departments}
        isSaving={actions.isSaving}
        createError={actions.createError}
        onClose={actions.closeCreateModal}
        onSubmit={actions.handleSaveSchedule}
      />

      {actions.scheduleToFill && (
        <FillFromTemplateModal
          schedule={actions.scheduleToFill}
          isFilling={actions.isFilling}
          fillError={actions.fillError}
          onClose={actions.closeFillModal}
          onSubmit={actions.handleFillFromTemplate}
        />
      )}

      <GenerateScheduleModal
        show={actions.showGenerateModal}
        schedules={[...finished, ...openSchedules]}
        selectedScheduleId={actions.selectedScheduleId}
        isGenerating={actions.isGenerating}
        stop={actions.stop}
        generateError={actions.generateError}
        onSelectSchedule={actions.setSelectedScheduleId}
        onClose={actions.closeGenerateModal}
        onSubmit={actions.handleGenerateSchedule}
        onStop={actions.handleStopGeneration}
      />

      {showImport && (
        <ImportShiftsModal
          schedules={openSchedules}
          onImported={(result) => {
            setImported(result);
            setShowImport(false);
          }}
          onClose={() => setShowImport(false)}
        />
      )}

      {actions.reviewedScheduleId !== null && (
        <ReplanReviewModal
          scheduleId={actions.reviewedScheduleId}
          isDeciding={actions.isDecidingReplan}
          decideError={actions.replanError}
          onDecide={actions.handleDecideReplan}
          onClose={actions.closeReplanReview}
        />
      )}
      </QueryState>
    </div>
  );
};

export default Schedule;
