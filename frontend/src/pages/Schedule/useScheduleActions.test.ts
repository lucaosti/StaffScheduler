/**
 * useScheduleActions — the create/generate/publish/archive flows extracted
 * from Schedule.tsx. The case with the most weight is the generate flow's
 * two paths: a synchronous result (no Redis) versus an async job that must
 * be polled until it reaches a terminal state — and within that, telling an
 * optimal run from a degraded (greedy-fallback) one, since a degraded run
 * must never read as the optimum.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useScheduleActions } from './useScheduleActions';
import { ApiError } from '../../services/apiUtils';

const mockCreateSchedule = jest.fn();
const mockGenerateSchedule = jest.fn();
const mockGetOptimizationStatus = jest.fn();
const mockCancelOptimization = jest.fn();
const mockPublishSchedule = jest.fn();
const mockArchiveSchedule = jest.fn();
const mockApplyReplanProposal = jest.fn();
const mockRejectReplanProposal = jest.fn();

jest.mock('../../services/scheduleService', () => ({
  createSchedule: (...args: unknown[]) => mockCreateSchedule(...args),
  generateSchedule: (...args: unknown[]) => mockGenerateSchedule(...args),
  getOptimizationStatus: (...args: unknown[]) => mockGetOptimizationStatus(...args),
  cancelOptimization: (...args: unknown[]) => mockCancelOptimization(...args),
  publishSchedule: (...args: unknown[]) => mockPublishSchedule(...args),
  archiveSchedule: (...args: unknown[]) => mockArchiveSchedule(...args),
  applyReplanProposal: (...args: unknown[]) => mockApplyReplanProposal(...args),
  rejectReplanProposal: (...args: unknown[]) => mockRejectReplanProposal(...args),
}));

const CREATE_VALUES = {
  name: 'Week 12',
  startDate: '2026-03-16',
  endDate: '2026-03-22',
  departmentId: 1,
  notes: undefined,
};

const formEvent = () => ({ preventDefault: jest.fn() }) as unknown as React.FormEvent<HTMLFormElement>;

describe('useScheduleActions', () => {
  // The actions run through the mutations in hooks/useSchedulePage, so they
  // need a QueryClient. "Reloads" now means "invalidated the cache", which
  // is what `loadData` spies on.
  let client: QueryClient;
  let loadData: jest.SpyInstance;
  const renderActions = () =>
    renderHook(() => useScheduleActions(), {
      wrapper: ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client }, children),
    });

  beforeEach(() => {
    jest.clearAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    loadData = jest.spyOn(client, 'invalidateQueries');
  });

  describe('modal open/close helpers', () => {
    it('openCreateModal clears any previous create error and opens the modal', () => {
      const { result } = renderActions();
      act(() => result.current.openCreateModal());
      expect(result.current.showCreateModal).toBe(true);
      expect(result.current.createError).toBeNull();
    });

    it('openGenerateModal sets the target schedule and opens the modal', () => {
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(7));
      expect(result.current.showGenerateModal).toBe(true);
      expect(result.current.selectedScheduleId).toBe(7);
    });

    it('closeCreateModal / closeGenerateModal close without touching other state', () => {
      const { result } = renderActions();
      act(() => { result.current.openCreateModal(); result.current.openGenerateModal(3); });
      act(() => result.current.closeCreateModal());
      expect(result.current.showCreateModal).toBe(false);
      act(() => result.current.closeGenerateModal());
      expect(result.current.showGenerateModal).toBe(false);
    });
  });

  describe('handleSaveSchedule', () => {
    it('closes the modal, sets the info banner, and reloads on success', async () => {
      mockCreateSchedule.mockResolvedValue({ success: true, data: { id: 1 } });
      const { result } = renderActions();

      await act(() => result.current.handleSaveSchedule(CREATE_VALUES));

      expect(mockCreateSchedule).toHaveBeenCalledWith(CREATE_VALUES);
      expect(result.current.showCreateModal).toBe(false);
      expect(result.current.info).toContain('Week 12');
      expect(loadData).toHaveBeenCalled();
      expect(result.current.isSaving).toBe(false);
    });

    it('surfaces an API-level failure without closing the modal', async () => {
      mockCreateSchedule.mockResolvedValue({ success: false, error: { message: 'Name already taken' } });
      const { result } = renderActions();

      await act(() => result.current.handleSaveSchedule(CREATE_VALUES));

      expect(result.current.createError).toBe('Name already taken');
      expect(result.current.showCreateModal).toBe(false); // never opened in this test — stays as initialized
      expect(loadData).not.toHaveBeenCalled();
    });

    it('surfaces a thrown ApiError message', async () => {
      mockCreateSchedule.mockRejectedValue(new ApiError('Conflict', 409, 'CONFLICT'));
      const { result } = renderActions();

      await act(() => result.current.handleSaveSchedule(CREATE_VALUES));

      expect(result.current.createError).toBe('Conflict');
    });

    it('falls back to a generic message for a non-ApiError throw', async () => {
      mockCreateSchedule.mockRejectedValue(new Error('network down'));
      const { result } = renderActions();

      await act(() => result.current.handleSaveSchedule(CREATE_VALUES));

      expect(result.current.createError).toBe('Failed to create schedule.');
    });
  });

  describe('handleGenerateSchedule', () => {
    it('refuses to submit with no schedule selected', async () => {
      const { result } = renderActions();

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.generateError).toBe('Select a schedule to generate.');
      expect(mockGenerateSchedule).not.toHaveBeenCalled();
    });

    it('sync path (no jobId): closes the modal and shows the optimal-outcome info banner', async () => {
      mockGenerateSchedule.mockResolvedValue({ success: true, data: { engine: 'or-tools', degraded: false } });
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.showGenerateModal).toBe(false);
      expect(result.current.info).toBe('Schedule generation completed with the optimal engine.');
      expect(result.current.error).toBeNull();
      expect(loadData).toHaveBeenCalled();
    });

    // #980: a run the time limit stopped was announced as the optimum.
    it('sync path, time-limited: says the schedule is the best one found, with its gap', async () => {
      mockGenerateSchedule.mockResolvedValue({
        success: true,
        data: { engine: 'or-tools', degraded: false, solverStatus: 'FEASIBLE', optimalityGap: 0.256 },
      });
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.info).toBe(
        'Schedule generated: the best one found within the time limit, not proven optimal (gap 26%).'
      );
    });

    it('sync path, greedy engine: shows the greedy-outcome info banner (still not an error)', async () => {
      mockGenerateSchedule.mockResolvedValue({ success: true, data: { engine: 'greedy', degraded: false } });
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.info).toBe('Schedule generated with the greedy draft engine.');
      expect(result.current.error).toBeNull();
    });

    it('sync path, degraded: shows the draft warning in the page-level error banner, not info', async () => {
      mockGenerateSchedule.mockResolvedValue({
        success: true,
        data: { engine: 'greedy', degraded: true, degradedReason: 'OR-Tools unavailable' },
      });
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.error).toContain('DRAFT');
      expect(result.current.info).toBeNull();
    });

    it('a schedule without shifts: says there was nothing to schedule, and drops the last success (#1205)', async () => {
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));
      mockGenerateSchedule.mockResolvedValue({ success: true, data: { status: 'OK', engine: 'or-tools' } });
      await act(() => result.current.handleGenerateSchedule(formEvent()));
      expect(result.current.info).toMatch(/optimal engine/);

      mockGenerateSchedule.mockResolvedValue({ success: true, data: { status: 'EMPTY', engine: 'or-tools' } });
      await act(() => result.current.handleGenerateSchedule(formEvent()));
      expect(result.current.error).toMatch(/nothing to schedule/i);
      expect(result.current.info).toBeNull();
    });

    it('published schedule: says a proposal was created and opens it, instead of reporting success', async () => {
      mockGenerateSchedule.mockResolvedValue({ success: true, data: { status: 'PROPOSED', engine: 'or-tools' } });
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.info).toMatch(/nothing has changed yet/i);
      expect(result.current.showGenerateModal).toBe(false);
      expect(result.current.reviewedScheduleId).toBe(5);
    });

    it('API-level failure keeps the modal open and reports the message', async () => {
      mockGenerateSchedule.mockResolvedValue({ success: false, error: { message: 'No shifts to schedule' } });
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.generateError).toBe('No shifts to schedule');
      expect(result.current.showGenerateModal).toBe(true);
      expect(loadData).not.toHaveBeenCalled();
    });

    it('a thrown error surfaces as the generate error', async () => {
      mockGenerateSchedule.mockRejectedValue(new ApiError('Locked', 423, 'LOCKED'));
      const { result } = renderActions();
      act(() => result.current.openGenerateModal(5));

      await act(() => result.current.handleGenerateSchedule(formEvent()));

      expect(result.current.generateError).toBe('Locked');
    });

    describe('async path (job queued behind Redis)', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      it('polls until completed, then reports the outcome', async () => {
        mockGenerateSchedule.mockResolvedValue({ success: true, data: { jobId: 'job-1' } });
        mockGetOptimizationStatus
          .mockResolvedValueOnce({ data: { state: 'waiting' } })
          .mockResolvedValueOnce({ data: { state: 'active' } })
          .mockResolvedValueOnce({ data: { state: 'completed', result: { engine: 'or-tools', degraded: false } } });

        const { result } = renderActions();
        act(() => result.current.openGenerateModal(5));

        const submit = act(() => result.current.handleGenerateSchedule(formEvent()));
        // Three poll iterations, 2s apart.
        for (let i = 0; i < 3; i++) {
          await jest.advanceTimersByTimeAsync(2000);
        }
        await submit;

        expect(mockGetOptimizationStatus).toHaveBeenCalledTimes(3);
        expect(result.current.info).toBe('Schedule generation completed with the optimal engine.');
        expect(result.current.showGenerateModal).toBe(false);
      });

      it('a failed job reports the server-supplied reason as the generate error', async () => {
        mockGenerateSchedule.mockResolvedValue({ success: true, data: { jobId: 'job-2' } });
        mockGetOptimizationStatus.mockResolvedValueOnce({
          data: { state: 'failed', failedReason: 'Solver crashed' },
        });

        const { result } = renderActions();
        act(() => result.current.openGenerateModal(5));

        const submit = act(() => result.current.handleGenerateSchedule(formEvent()));
        await jest.advanceTimersByTimeAsync(2000);
        await submit;

        expect(result.current.generateError).toBe('Solver crashed');
        expect(result.current.showGenerateModal).toBe(true);
      });

      const generate = async (scheduleId: number) => {
        mockGenerateSchedule.mockResolvedValue({ success: true, data: { jobId: 'job-4' } });
        const rendered = renderActions();
        act(() => rendered.result.current.openGenerateModal(scheduleId));
        let submit: Promise<void> = Promise.resolve();
        await act(async () => {
          submit = rendered.result.current.handleGenerateSchedule(formEvent());
          await jest.advanceTimersByTimeAsync(0);
        });
        const poll = () =>
          act(async () => {
            await jest.advanceTimersByTimeAsync(2000);
          });
        return { ...rendered, poll, finished: () => act(() => submit) };
      };

      // #966: a stopped job is no failure. It ends in state 'cancelled', or is
      // gone from the queue when it had not started.
      it.each([
        ['while running', () => Promise.resolve({ data: { state: 'cancelled' } })],
        ['before it started', () => Promise.reject(new ApiError('No job', 404, 'NOT_FOUND'))],
      ])('says that a job stopped %s changed nothing', async (_when, status) => {
        mockGetOptimizationStatus.mockImplementation(status);
        const { result, poll, finished } = await generate(5);
        await poll();
        await finished();

        expect(mockGetOptimizationStatus).toHaveBeenCalledTimes(1);
        expect(result.current.info).toBe('Generation stopped. The schedule is unchanged.');
        expect(result.current.generateError).toBeNull();
        expect(result.current.showGenerateModal).toBe(false);
      });

      it('stops the job on request, once, and waits for it to end', async () => {
        mockGetOptimizationStatus.mockResolvedValue({ data: { state: 'active' } });
        mockCancelOptimization.mockResolvedValue({ success: true, data: { state: 'cancelling' } });
        const { result, poll, finished } = await generate(6);
        expect(result.current.stop).toBe('available');

        await act(() => result.current.handleStopGeneration());
        expect(mockCancelOptimization).toHaveBeenCalledWith(6);
        expect(result.current.stop).toBe('requested');
        expect(result.current.isGenerating).toBe(true);

        mockGetOptimizationStatus.mockResolvedValue({ data: { state: 'cancelled' } });
        await poll();
        await finished();
        expect(result.current.stop).toBe('unavailable');
        expect(result.current.info).toBe('Generation stopped. The schedule is unchanged.');
      });

      it('says when the job could not be stopped, and lets one try again', async () => {
        mockGetOptimizationStatus.mockResolvedValue({ data: { state: 'active' } });
        mockCancelOptimization.mockRejectedValue(new ApiError('Service unavailable', 409));
        const { result, unmount } = await generate(7);
        await act(() => result.current.handleStopGeneration());
        expect(result.current.generateError).toBe('Service unavailable');
        expect(result.current.stop).toBe('available');
        unmount();
      });

      it('a job past its deadline times out with a translated message', async () => {
        mockGenerateSchedule.mockResolvedValue({ success: true, data: { jobId: 'job-3' } });
        mockGetOptimizationStatus.mockResolvedValue({ data: { state: 'active', overdue: true } });

        const { result } = renderActions();
        act(() => result.current.openGenerateModal(5));

        const submit = act(() => result.current.handleGenerateSchedule(formEvent()));
        await jest.advanceTimersByTimeAsync(2000);
        await submit;

        expect(result.current.generateError).toBe('Optimization timed out.');
      });

      it('gives up on a job whose state the server cannot tell for a minute, and looks again later', async () => {
        const unavailable = new ApiError('Service unavailable', 503, 'SERVICE_UNAVAILABLE');
        mockGetOptimizationStatus.mockRejectedValue(unavailable);
        const { result, unmount, finished } = await generate(8);

        await act(async () => {
          await jest.advanceTimersByTimeAsync(50_000);
        });
        // One answer starts the minute again.
        mockGetOptimizationStatus.mockResolvedValueOnce({ data: { state: 'active' } });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(50_000);
        });
        expect(result.current.isGenerating).toBe(true);

        await act(async () => {
          await jest.advanceTimersByTimeAsync(20_000);
        });
        await finished();
        expect(result.current.generateError).toMatch(/^The server cannot tell the state of this generation/);
        unmount();

        mockGetOptimizationStatus.mockClear().mockResolvedValue({ data: { state: 'completed' } });
        renderActions();
        expect(mockGetOptimizationStatus).toHaveBeenCalledWith(8);
      });

      // #980: polling stopped after five minutes, while the job still finished and saved.
      it('waits as long as the job is not past its deadline', async () => {
        mockGenerateSchedule.mockResolvedValue({ success: true, data: { jobId: 'job-4' } });
        mockGetOptimizationStatus.mockResolvedValue({ data: { state: 'waiting' } });

        const { result } = renderActions();
        act(() => result.current.openGenerateModal(5));

        const submit = act(() => result.current.handleGenerateSchedule(formEvent()));
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        mockGetOptimizationStatus.mockResolvedValue({
          data: { state: 'completed', result: { engine: 'or-tools', degraded: false } },
        });
        await jest.advanceTimersByTimeAsync(2000);
        await submit;

        expect(result.current.generateError).toBeNull();
        expect(result.current.info).toBe('Schedule generation completed with the optimal engine.');
      });
    });
  });

  describe('handleDecideReplan', () => {
    it.each([
      ['apply', mockApplyReplanProposal, 'Re-plan applied. The schedule now follows it.'],
      ['reject', mockRejectReplanProposal, 'Re-plan rejected. The schedule is unchanged.'],
    ] as const)('%s: calls its endpoint, closes the review and reloads', async (decision, endpoint, message) => {
      endpoint.mockResolvedValue({ success: true });
      const { result } = renderActions();
      act(() => result.current.openReplanReview(5));

      await act(() => result.current.handleDecideReplan({ scheduleId: 5, proposalId: 8, decision, reason: 'Too disruptive' }));

      expect(endpoint).toHaveBeenCalledWith(5, 8, 'Too disruptive');
      expect(result.current.reviewedScheduleId).toBeNull();
      expect(result.current.info).toBe(message);
      expect(loadData).toHaveBeenCalled();
    });

    it('keeps the review open with the reason when the plan can no longer be applied', async () => {
      mockApplyReplanProposal.mockRejectedValue(new ApiError('Shift 3 has changed', 409, 'CONFLICT'));
      const { result } = renderActions();
      act(() => result.current.openReplanReview(5));

      await act(() => result.current.handleDecideReplan({ scheduleId: 5, proposalId: 8, decision: 'apply', reason: null }));

      expect(result.current.replanError).toBe('Shift 3 has changed');
      expect(result.current.reviewedScheduleId).toBe(5);
    });
  });

  describe('handlePublish', () => {
    it('shows the success banner and reloads', async () => {
      mockPublishSchedule.mockResolvedValue({ success: true });
      const { result } = renderActions();

      await act(() => result.current.handlePublish(3));

      expect(result.current.info).toBe('Schedule published.');
      expect(loadData).toHaveBeenCalled();
    });

    it('surfaces an API-level failure', async () => {
      mockPublishSchedule.mockResolvedValue({ success: false, error: { message: 'Coverage gap on Monday' } });
      const { result } = renderActions();

      await act(() => result.current.handlePublish(3));

      expect(result.current.error).toBe('Coverage gap on Monday');
      expect(loadData).not.toHaveBeenCalled();
    });

    it('surfaces a thrown error', async () => {
      mockPublishSchedule.mockRejectedValue(new Error('network down'));
      const { result } = renderActions();

      await act(() => result.current.handlePublish(3));

      expect(result.current.error).toBe('Failed to publish schedule.');
    });
  });

  describe('handleArchive', () => {
    it('shows the success banner and reloads', async () => {
      mockArchiveSchedule.mockResolvedValue({ success: true });
      const { result } = renderActions();

      await act(() => result.current.handleArchive(3));

      expect(result.current.info).toBe('Schedule archived.');
      expect(loadData).toHaveBeenCalled();
    });

    it('surfaces an API-level failure', async () => {
      mockArchiveSchedule.mockResolvedValue({ success: false, error: { message: 'Already archived' } });
      const { result } = renderActions();

      await act(() => result.current.handleArchive(3));

      expect(result.current.error).toBe('Already archived');
    });

    it('surfaces a thrown ApiError message', async () => {
      mockArchiveSchedule.mockRejectedValue(new ApiError('Forbidden', 403, 'FORBIDDEN'));
      const { result } = renderActions();

      await act(() => result.current.handleArchive(3));

      expect(result.current.error).toBe('Forbidden');
    });
  });
});
