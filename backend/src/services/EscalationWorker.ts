/**
 * Escalates overdue approval steps on an interval.
 *
 * Every replica runs it: `processEscalations` hands over each step in its own
 * transaction, guarded by `status = 'pending'`, so a step moves once however
 * many runs overlap. A Redis lock would only save the repeated query, and would
 * tie escalation to Redis being up.
 *
 * @author Luca Ostinelli
 */

import type { Pool } from 'mysql2/promise';
import { config } from '../config';
import { logger } from '../config/logger';
import { recordEscalationRun } from '../observability/metrics';
import { ApprovalDecisionService } from './ApprovalDecisionService';
import { createPollingWorker } from './PollingWorker';

/** Runs one check. Returns how many steps it escalated. Exported for tests. */
export async function escalateOverdueOnce(pool: Pool): Promise<number> {
  try {
    const { escalated } = await new ApprovalDecisionService(pool).processEscalations();
    recordEscalationRun(escalated);
    return escalated;
  } catch (err) {
    logger.error('Escalation run failed', { error: err instanceof Error ? err.message : err });
    return 0;
  }
}

const worker = createPollingWorker('Escalation', escalateOverdueOnce);

/** Starts the worker, unless the interval is 0. Call once at startup. */
export function startEscalationWorker(pool: Pool, pollMs: number = config.approvals.escalationIntervalMs): void {
  worker.start(pool, pollMs, () => pollMs > 0);
}

/** Stop the worker on graceful shutdown. */
export function stopEscalationWorker(): void {
  worker.stop();
}
