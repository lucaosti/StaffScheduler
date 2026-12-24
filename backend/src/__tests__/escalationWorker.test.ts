/**
 * EscalationWorker unit tests: the interval, the switch-off and the failure
 * path. That overlapping runs hand a step over once is proven on MySQL in
 * integration/approvalWorkflows.integration.test.ts.
 */

import { ApprovalDecisionService } from '../services/ApprovalDecisionService';
import { escalateOverdueOnce, startEscalationWorker, stopEscalationWorker } from '../services/EscalationWorker';
import { registry } from '../observability/metrics';

const pool = {} as never;
let run: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-05-01T00:00:00Z') });
  run = jest.spyOn(ApprovalDecisionService.prototype, 'processEscalations').mockResolvedValue({ escalated: 2, items: [] });
});

afterEach(() => {
  stopEscalationWorker();
  jest.useRealTimers();
  jest.restoreAllMocks();
  registry.resetMetrics();
});

it('escalates on the configured interval until it is stopped', async () => {
  startEscalationWorker(pool, 1000);
  await jest.advanceTimersByTimeAsync(2500);
  expect(run).toHaveBeenCalledTimes(2);
  expect(await registry.metrics()).toMatch(/^approval_escalations_total 4$/m);

  stopEscalationWorker();
  await jest.advanceTimersByTimeAsync(5000);
  expect(run).toHaveBeenCalledTimes(2);
});

it('checks every five minutes by default', async () => {
  startEscalationWorker(pool);
  await jest.advanceTimersByTimeAsync(300_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([0, NaN])('does not start with an interval of %s', async (interval) => {
  startEscalationWorker(pool, interval);
  await jest.advanceTimersByTimeAsync(1000);
  expect(run).not.toHaveBeenCalled();
});

it('records when a run completed', async () => {
  await expect(escalateOverdueOnce(pool)).resolves.toBe(2);
  expect(await registry.metrics()).toContain(
    `approval_escalation_last_run_timestamp_seconds ${Date.parse('2026-05-01T00:00:00Z') / 1000}`
  );
});

it.each([new Error('db down'), 'db down'])('survives a failed run without recording it (%s)', async (failure) => {
  run.mockRejectedValue(failure);
  await expect(escalateOverdueOnce(pool)).resolves.toBe(0);
  expect(await registry.metrics()).toMatch(/^approval_escalation_last_run_timestamp_seconds 0$/m);
});
