/**
 * Borrowing a pooled connection so it cannot be leaked.
 *
 * WHY THIS EXISTS. 23 services each wrote the same connection lifecycle by
 * hand, 52 times over:
 *
 *   const conn = await this.pool.getConnection();
 *   try { … } catch { … } finally { conn.release(); }
 *
 * All 52 were written correctly. That is the argument FOR this helper rather
 * than against it: they were 52 independent chances to omit the `finally`, and
 * omitting it leaks a pooled connection on the error path only — a failure that
 * surfaces later, under load, as pool exhaustion, with nothing in the stack
 * pointing at the transaction that caused it. Here the release cannot be
 * forgotten, because there is one place left to forget it.
 *
 * WHY THIS DOES NOT OWN THE TRANSACTION. The obvious version of this helper
 * also runs `beginTransaction`/`commit`/`rollback` around the callback. It was
 * rejected after measuring the call sites: in 45 of the 52, work continues
 * AFTER `commit()` inside the same `try` — a post-commit read, a notification,
 * a log line. Handing the transaction to the helper would run that work inside
 * the transaction, silently changing what is atomic; splitting each site at its
 * commit boundary instead is 45 individual judgements about transaction scope,
 * in code where the tests mock the connection and mostly do not assert ordering
 * relative to `commit()`. Guaranteeing the release is the property worth having
 * structurally; the begin/commit/rollback stay visible at the call site, where
 * the reader can see exactly what is atomic. See #721.
 *
 * TWO CALL SITES DELIBERATELY KEEP THE EXPLICIT FORM, because a callback would
 * change their control flow rather than merely their shape:
 *
 *   - `UserDirectoryService.importFromVcf` borrows a connection INSIDE a `for`
 *     loop over vCards and uses `continue` to skip a bad card. A `continue`
 *     cannot cross a function boundary, and a `return` would abandon the
 *     remaining cards instead of skipping one.
 *   - `ShiftSwapService.respondAsTarget` returns early from inside the `try`
 *     while further work follows the statement; inside a callback that return
 *     would yield to the callback, not to the method, and the following work
 *     would run when today it does not.
 *
 * Both are correct as written. Rewriting them to fit the helper would mean
 * restructuring real control flow for uniformity's sake, which is the trade
 * this refactor exists to avoid.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logger } from '../config/logger';

const effects = new WeakMap<PoolConnection, Array<() => void>>();

/** Runs `effect` once the transaction on `conn` has been committed with `commit`. */
export const afterCommit = (conn: PoolConnection, effect: () => void): void => {
  effects.set(conn, [...(effects.get(conn) ?? []), effect]);
};

/** Commits, then runs what the transaction registered with `afterCommit`. */
export const commit = async (conn: PoolConnection): Promise<void> => {
  await conn.commit();
  const due = effects.get(conn) ?? [];
  effects.delete(conn);
  for (const effect of due) {
    try {
      effect();
    } catch (error) {
      // The change is saved: what follows it must not fail the request.
      logger.error('An effect after a commit failed', { error: (error as Error).message });
    }
  }
};

/**
 * Runs `work` with a connection borrowed from `pool`, releasing it afterwards
 * whether `work` resolves or throws. Errors propagate untouched — a service's
 * typed errors (`ConflictError`, `NotFoundError`, …) are how the route layer
 * renders a status, so swallowing one here would turn a 409 into a 500.
 *
 * Transactions are the caller's business: begin, commit and roll back on the
 * connection this hands over.
 */
export const usingConnection = async <T>(
  pool: Pool,
  work: (conn: PoolConnection) => Promise<T>
): Promise<T> => {
  const conn = await pool.getConnection();
  try {
    return await work(conn);
  } finally {
    // Left over after a rollback, and not for the next user of the connection.
    effects.delete(conn);
    conn.release();
  }
};

/**
 * Runs `work` inside a transaction: commits when it resolves, rolls back and
 * rethrows when it rejects, and always releases the connection.
 *
 * Used by `Database.transaction()` and available to any new call site whose
 * unit of work genuinely ends at the commit. Existing sites were deliberately
 * NOT migrated onto it — see the module header for why.
 */
export const withTransaction = <T>(
  pool: Pool,
  work: (conn: PoolConnection) => Promise<T>
): Promise<T> =>
  usingConnection(pool, async (conn) => {
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await commit(conn);
      return result;
    } catch (error) {
      // WHY THE ROLLBACK IS ITSELF GUARDED. `rollback()` talks to the server,
      // so it fails exactly when the server is the problem — a dropped
      // connection, a timeout. Letting that rejection escape replaces the
      // error that actually explains the failure (the constraint violation,
      // the NotFoundError) with the symptom that followed it, and the original
      // is then unrecoverable: the caller sees "connection lost" and the real
      // cause is gone. The original always propagates; the rollback failure is
      // logged, because it is worth knowing and worth nothing as a return
      // value. A call site writing this by hand would have to think of it, and
      // none of the 52 that used to did.
      try {
        await conn.rollback();
      } catch (rollbackError) {
        logger.error('Rollback failed; propagating the original error', {
          rollbackError: (rollbackError as Error).message,
          originalError: (error as Error).message,
        });
      }
      throw error;
    }
  });

const LOCK_KEY = "SHA1(CONCAT(DATABASE(), ':', ?))";

/**
 * Runs `work` while holding the MySQL named lock `name`, or throws `busy()`
 * without running it when another session holds the lock.
 *
 * WHY A NAMED LOCK and not `SELECT … FOR UPDATE` on a row. The work this
 * guards (a schedule generation, #963) reads, runs a solver for seconds and
 * writes in its own transactions; a row lock would have to keep one
 * transaction open across all of it, blocking every unrelated writer of that
 * row for the duration. A named lock belongs to a connection, not a
 * transaction, binds only callers that ask for it, and is released by the
 * server if the connection dies — a crashed holder cannot wedge it. It also
 * holds across backend replicas, which an in-process mutex would not.
 *
 * `GET_LOCK(…, 0)` does not wait: a second caller is told at once rather
 * than queued behind a run whose result makes its own redundant.
 *
 * MySQL lock names are server-wide and capped at 64 characters, hence the
 * hashed, database-prefixed key. A connection whose RELEASE_LOCK failed is
 * destroyed: back in the pool it could hold the lock indefinitely.
 */
export const withNamedLock = <T>(
  pool: Pool,
  name: string,
  busy: () => Error,
  work: () => Promise<T>
): Promise<T> =>
  usingConnection(pool, async (conn) => {
    const [rows] = await conn.query<RowDataPacket[]>(`SELECT GET_LOCK(${LOCK_KEY}, 0) AS acquired`, [name]);
    if (Number(rows[0].acquired) !== 1) throw busy();
    try {
      return await work();
    } finally {
      try {
        await conn.query(`SELECT RELEASE_LOCK(${LOCK_KEY})`, [name]);
      } catch (error) {
        logger.error('Releasing a named lock failed; destroying its connection', {
          name,
          error: (error as Error).message,
        });
        conn.destroy();
      }
    }
  });
