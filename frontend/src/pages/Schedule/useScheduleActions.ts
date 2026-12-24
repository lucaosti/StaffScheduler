/**
 * useScheduleActions — the create/edit/copy/delete/fill/generate/publish/archive flows for the
 * Schedule page: local modal and banner state around the mutations in
 * `hooks/useSchedulePage`. Extracted out of Schedule.tsx so the page
 * component is left with data wiring and layout.
 *
 * Only UI state lives here. The calls, their pending flags, the optimization
 * polling and the cache invalidation are the mutations' (#844): this hook
 * used to keep its own `isCreating`/`isGenerating` flags and re-run a manual
 * reload that refreshed this page alone.
 *
 * @author Luca Ostinelli
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CreateShiftsFromTemplateRequest } from '@staff-scheduler/shared';
import type { Schedule } from '../../types';
import { ApiError } from '../../services/apiUtils';
import {
  useFinishedOptimizationRefresh,
  useScheduleMutations,
  type OptimizationOutcome,
  type ReplanDecision,
} from '../../hooks/useSchedulePage';
import type { CreateScheduleValues, ScheduleSource } from '../Schedule/CreateScheduleModal';

const isAbort = (err: unknown) => err instanceof DOMException && err.name === 'AbortError';

/**
 * The message to show for a failed action. Only an ApiError's own text is
 * trusted for display (a raw Error's message may be an unhelpful runtime
 * string), and an empty one means the server gave none.
 */
const failureMessage = (err: unknown, fallback: string) =>
  err instanceof ApiError && err.message ? err.message : fallback;

export function useScheduleActions() {
  const { t } = useTranslation();
  const mutations = useScheduleMutations();
  // Refreshes the views a job abandoned on a previous visit has since changed.
  useFinishedOptimizationRefresh();
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [source, setSource] = useState<ScheduleSource | null>(null);
  const [showGenerateModal, setShowGenerateModal] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [selectedScheduleId, setSelectedScheduleId] = useState<string | number | null>(null);
  // Not there until the server has queued a job, then usable once.
  const [stop, setStop] = useState<'unavailable' | 'available' | 'requested'>('unavailable');
  const [reviewedScheduleId, setReviewedScheduleId] = useState<string | number | null>(null);
  const [replanError, setReplanError] = useState<string | null>(null);

  // The schedule being filled from a template; null keeps the modal closed.
  const [scheduleToFill, setScheduleToFill] = useState<Schedule | null>(null);
  const [fillError, setFillError] = useState<string | null>(null);

  // Optimization polling outlives a render but not the page: leaving it
  // aborts the poll instead of letting it run until the job ends against
  // an unmounted screen. The job itself keeps running server-side.
  const pollController = useRef<AbortController | null>(null);
  useEffect(() => () => pollController.current?.abort(), []);

  const openForm = (from: ScheduleSource | null) => {
    setCreateError(null);
    setSource(from);
    setShowCreateModal(true);
  };
  const openCreateModal = () => openForm(null);
  const openEditModal = (schedule: Schedule) => openForm({ mode: 'edit', schedule });
  const openDuplicateModal = (schedule: Schedule) => openForm({ mode: 'duplicate', schedule });

  const openGenerateModal = (scheduleId: string | number | null) => {
    setGenerateError(null);
    setSelectedScheduleId(scheduleId);
    setShowGenerateModal(true);
  };

  const openReplanReview = (scheduleId: string | number) => {
    setReplanError(null);
    setReviewedScheduleId(scheduleId);
  };

  // Values arrive already validated against the shared createScheduleBody schema
  // (the modal uses it via zodResolver), so this handler only performs the call.
  const handleSaveSchedule = async (values: CreateScheduleValues) => {
    const { name, startDate, endDate, departmentId, notes, previousScheduleId } = values;
    setCreateError(null);
    const editing = source?.mode === 'edit';
    let message = t(editing ? 'schedule.savedMessage' : 'schedule.createdMessage', { name });
    try {
      if (!source) {
        await mutations.create.mutateAsync({ name, startDate, endDate, departmentId, notes });
      } else if (editing) {
        await mutations.update.mutateAsync({
          id: source.schedule.id, name, startDate, endDate, notes, previousScheduleId,
        });
      } else {
        const { data } = await mutations.duplicate.mutateAsync({ id: source.schedule.id, name, startDate, endDate });
        if (data?.skippedShifts) message += ` ${t('schedule.duplicateSkipped', { skipped: data.skippedShifts })}`;
      }
      setShowCreateModal(false);
      setInfo(message);
    } catch (err) {
      setCreateError(failureMessage(err, t(editing ? 'schedule.saveFailed' : 'schedule.createFailed')));
    }
  };

  const openFillModal = (schedule: Schedule) => {
    setFillError(null);
    setScheduleToFill(schedule);
  };

  const handleFillFromTemplate = async (values: CreateShiftsFromTemplateRequest) => {
    if (!scheduleToFill) return;
    setFillError(null);
    try {
      const { data } = await mutations.fillFromTemplate.mutateAsync({ scheduleId: scheduleToFill.id, ...values });
      setScheduleToFill(null);
      setInfo(
        t('schedule.fill.done', {
          created: data?.shiftIds.length ?? 0,
          skipped: data?.skippedDates.length ?? 0,
        })
      );
    } catch (err) {
      setFillError(failureMessage(err, t('schedule.fill.failed')));
    }
  };

  // A completion message that makes the engine unmistakable: the optimal run is
  // reported plainly, a degraded run is flagged prominently as a draft so it is
  // never mistaken for the optimum (the whole point of the degraded signal).
  const describeOutcome = (outcome?: OptimizationOutcome): { message: string; warning: boolean } => {
    if (outcome?.status === 'EMPTY') {
      return { warning: true, message: t('schedule.emptyOutcome') };
    }
    if (outcome?.degraded) {
      const reason = outcome.degradedReason ? ` (${outcome.degradedReason})` : '';
      return { warning: true, message: t('schedule.draftOutcome', { reason }) };
    }
    if (outcome?.engine === 'greedy') {
      return { warning: false, message: t('schedule.greedyOutcome') };
    }
    if (outcome?.solverStatus === 'FEASIBLE') {
      return {
        warning: false,
        message: t('schedule.timeLimitedOutcome', { gap: Math.round((outcome.optimalityGap ?? 0) * 100) }),
      };
    }
    return { warning: false, message: t('schedule.optimalOutcome') };
  };

  const handleGenerateSchedule = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setGenerateError(null);

    if (!selectedScheduleId) {
      setGenerateError(t('schedule.selectScheduleRequired'));
      return;
    }

    pollController.current?.abort();
    const controller = new AbortController();
    pollController.current = controller;
    try {
      const outcome = await mutations.generate.mutateAsync({
        scheduleId: selectedScheduleId,
        signal: controller.signal,
        onQueued: () => setStop('available'),
        messages: {
          failed: t('schedule.optimizationFailedDefault'),
          timedOut: t('schedule.optimizationTimedOut'),
          unknown: t('schedule.optimizationUnknown'),
        },
      });
      setShowGenerateModal(false);
      if (outcome?.status === 'CANCELLED') {
        setError(null);
        setInfo(t('schedule.generationStopped'));
        return;
      }
      if (outcome?.status === 'PROPOSED') {
        setError(null);
        setInfo(t('schedule.replan.created'));
        openReplanReview(selectedScheduleId);
        return;
      }
      const { message, warning } = describeOutcome(outcome);
      // A draft, or a run with nothing to schedule, goes in the prominent
      // page-level alert; it replaces what the last run reported.
      setError(warning ? message : null);
      setInfo(warning ? null : message);
    } catch (err) {
      if (isAbort(err)) return; // the page went away; nobody to tell
      setGenerateError(failureMessage(err, t('schedule.generateFailed')));
    } finally {
      setStop('unavailable');
    }
  };

  // The generation being polled ends once the server has stopped it.
  const handleStopGeneration = async () => {
    setGenerateError(null);
    setStop('requested');
    try {
      await mutations.stopGeneration.mutateAsync(selectedScheduleId!);
    } catch (err) {
      setGenerateError(failureMessage(err, t('schedule.stopFailed')));
      setStop('available');
    }
  };

  const handleDecideReplan = async (decision: ReplanDecision) => {
    setReplanError(null);
    try {
      await mutations.decideReplan.mutateAsync(decision);
      setReviewedScheduleId(null);
      setError(null);
      setInfo(t(decision.decision === 'apply' ? 'schedule.replan.applied' : 'schedule.replan.rejected'));
    } catch (err) {
      setReplanError(failureMessage(err, t('schedule.replan.failed')));
    }
  };

  const runStatusChange = async (
    mutate: (id: string | number) => Promise<unknown>,
    id: string | number,
    successMessage: string,
    failedMessage: string
  ) => {
    setError(null);
    setInfo(null);
    try {
      await mutate(id);
      setInfo(successMessage);
    } catch (err) {
      setError(failureMessage(err, failedMessage));
    }
  };

  const handlePublish = (id: string | number) =>
    runStatusChange(mutations.publish.mutateAsync, id, t('schedule.publishSuccess'), t('schedule.publishFailed'));

  const handleArchive = (id: string | number) =>
    runStatusChange(mutations.archive.mutateAsync, id, t('schedule.archiveSuccess'), t('schedule.archiveFailed'));

  const handleDelete = (id: string | number) =>
    runStatusChange(mutations.remove.mutateAsync, id, t('schedule.deleteSuccess'), t('schedule.deleteFailed'));

  return {
    error,
    info,
    showCreateModal,
    source,
    showGenerateModal,
    createError,
    generateError,
    isSaving: mutations.create.isPending || mutations.update.isPending || mutations.duplicate.isPending,
    isGenerating: mutations.generate.isPending,
    stop,
    selectedScheduleId,
    setSelectedScheduleId,
    reviewedScheduleId,
    replanError,
    isDecidingReplan: mutations.decideReplan.isPending,
    openReplanReview,
    closeReplanReview: () => setReviewedScheduleId(null),
    handleDecideReplan,
    openCreateModal,
    openEditModal,
    openDuplicateModal,
    openGenerateModal,
    scheduleToFill,
    fillError,
    isFilling: mutations.fillFromTemplate.isPending,
    openFillModal,
    closeFillModal: () => setScheduleToFill(null),
    handleFillFromTemplate,
    closeCreateModal: () => setShowCreateModal(false),
    closeGenerateModal: () => setShowGenerateModal(false),
    handleSaveSchedule,
    handleDelete,
    handleGenerateSchedule,
    handleStopGeneration,
    handlePublish,
    handleArchive,
  };
}
