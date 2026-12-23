/**
 * Redis connection manager — shared-state backend, on by default.
 *
 * Why Redis is used automatically (not opt-in): the shared caches (JTI
 * blacklist, auth-context, module state) are correct and consistent across
 * multiple backend instances only when they live outside the process, so
 * Redis is enabled by default and the app uses it whenever it is reachable.
 * That makes horizontal scaling and restart-surviving token revocation the
 * default behaviour rather than something an operator must remember to turn
 * on. It is not a *hard* dependency, though: the caches fall back to
 * process-local state transparently when Redis is unreachable, so a bare
 * `npm run dev` without a Redis running still works — it simply loses the
 * cross-instance guarantees it would not have had anyway. `REDIS_ENABLED=false`
 * suppresses connection attempts entirely for deployments that cannot run
 * Redis.
 *
 * Why a lazy singleton: the client connects only on first use, so importing
 * this module never opens a socket in tests. A transiently unavailable Redis
 * degrades to reconnection attempts rather than crashing the process, and the
 * connection-error log is emitted once (not per failed command) so a
 * Redis-less dev environment is not flooded.
 *
 * Why reconnection never gives up (#969): the retry strategy used to return
 * null after ten attempts, which tells ioredis to stop for good — so a Redis
 * outage longer than ~11 s left the shared caches, the SSE fan-out, the
 * limiter's shared counters and the optimization queue degraded until the
 * process was restarted, even after Redis was back. Every caller already
 * falls back while Redis is away, so retrying costs nothing but a connection
 * attempt; it continues forever with exponential backoff capped at
 * RECONNECT_MAX_DELAY_MS, and with jitter so N replicas do not all reconnect
 * in the same instant. The same strategy is given to BullMQ's connections.
 *
 * Why ioredis over node-redis: ioredis has first-class cluster/sentinel
 * support and a mature reconnection model, which matter the moment this is
 * used for real multi-instance deployments; the API surface used here is
 * small enough that the choice is easy to revisit.
 */

import Redis, { ReplyError } from 'ioredis';
import { config } from './index';
import { logger } from './logger';
import { countRedisFallback, countRedisReconnectAttempt, setRedisConnected } from '../observability/metrics';
import { settleWithin } from '../utils/timeout';

let client: Redis | null = null;
let subscriber: Redis | null = null;
let errorLogged = false;
/** Whether the shared connection has been ready at least once (see getRequestPathRedis). */
let everReady = false;
/** Until when the request path routes around a Redis that did not answer a command. */
let bypassUntil = 0;
/** Until when a failed command belongs to an incident already logged. */
let failureLoggedUntil = 0;

/** Bound on every Redis command; a frozen Redis fails a command after this. */
export const COMMAND_TIMEOUT_MS = 500;
/** How long the request path uses in-process state after a failed command. */
export const REQUEST_PATH_BYPASS_MS = 5_000;
/** Bound on the health endpoint's PING. */
export const HEALTH_PING_TIMEOUT_MS = 1_000;

/** Ceiling of the reconnection backoff. */
export const RECONNECT_MAX_DELAY_MS = 10_000;
const RECONNECT_BASE_DELAY_MS = 200;

/**
 * Delay before reconnection attempt `times` (1-based): exponential from
 * RECONNECT_BASE_DELAY_MS, capped at RECONNECT_MAX_DELAY_MS, then jittered
 * into the upper half of that ceiling ("equal jitter": never less than half
 * the backoff, so the cap still bounds how fast a down Redis is probed).
 * Never null — null would end reconnection permanently.
 */
export const reconnectDelay = (times: number): number => {
  const ceiling = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(times - 1, 16));
  return Math.max(1, Math.round(ceiling / 2 + Math.random() * (ceiling / 2)));
};

/** True when Redis is enabled; callers use this to pick Redis vs. in-process state. */
export const isRedisConfigured = (): boolean => config.redis.enabled && Boolean(config.redis.url);

/**
 * Returns the shared client, creating it on first call. Returns null when
 * Redis is not configured, so callers fall back to process-local behaviour
 * without a special case at every site.
 */
export const getRedis = (): Redis | null => {
  if (!isRedisConfigured()) return null;
  if (client) return client;

  // Connects now, on first use rather than at import (this function is the
  // only constructor call), so module import stays side-effect-free while
  // the connection is already being established when the first request
  // arrives — the request path below only uses a connection that is ready.
  client = new Redis(config.redis.url as string, {
    // A command waiting out an outage is failed after two reconnection
    // attempts; callers treat a rejected command as "fall back", so an outage
    // degrades gracefully rather than blocking requests.
    maxRetriesPerRequest: 2,
    // Fail a connection attempt fast so a Redis-less local run falls back to
    // in-process state in ~1s instead of hanging a request on a dead socket.
    connectTimeout: 1000,
    // Every command is bounded (#970). A FROZEN Redis — connected, never
    // answering — is invisible to the two settings above: the socket is up,
    // so nothing reconnects and nothing is refused, and a command used to
    // wait forever (throughput fell from 183.6 to 1.5 rps, health hung).
    commandTimeout: COMMAND_TIMEOUT_MS,
    // Forever, with capped and jittered backoff (#969; see the header).
    retryStrategy: reconnectDelay,
  });

  // The connection state, for /metrics (#969). `close` fires on every lost
  // connection, `reconnecting` on every attempt to restore it; `ready` is
  // handled below, with the log reset.
  client.on('close', () => setRedisConnected(false));
  client.on('reconnecting', () => countRedisReconnectAttempt());

  client.on('error', (err) => {
    // Log once, at warn: a Redis blip (or a Redis-less local run) is expected
    // operational noise the caches recover from, not an application fault, and
    // logging every failed reconnect would flood the output. Reset on a
    // successful reconnect so a later, genuinely new outage is still surfaced.
    if (!errorLogged) {
      logger.warn('Redis connection error (caches fall back to in-process state)', {
        message: err.message,
      });
      errorLogged = true;
    }
  });
  client.on('ready', () => {
    if (errorLogged) logger.info('Redis connection restored');
    errorLogged = false;
    everReady = true;
    setRedisConnected(true);
  });

  return client;
};

/**
 * The client for REQUEST-PATH work (caches, limiter, revocation checks), or
 * null when that work should use its in-process fallback right now (#970).
 *
 * Two cases answer null although Redis is configured:
 *
 *   - the connection is down (it was ready once and is now reconnecting):
 *     a command would sit in ioredis' offline queue until the reconnect
 *     attempts ran out, and the request with it — the "8 s worst latency"
 *     with Redis stopped. The fallback is immediate instead. Before the
 *     first `ready` the connection is still being established, and commands
 *     are let through to wait for it (bounded by commandTimeout), so the
 *     first requests after boot are not served from a cache no other
 *     replica can see;
 *   - Redis left a command unanswered in the last REQUEST_PATH_BYPASS_MS: the
 *     signature of a frozen Redis, whose connection still looks ready. One
 *     request pays the command timeout, then the request path routes around
 *     Redis for a few seconds and probes it again — so a hung Redis costs
 *     one bounded wait per window, not one per command of every request.
 *
 * Callers whose command must not be skipped (pub/sub, the optimization queue,
 * token revocations, permission invalidations) use `getRedis()`: skipping it
 * would lose an event or a revocation rather than a cache hit, and
 * `commandTimeout` bounds the wait.
 */
export const getRequestPathRedis = (): Redis | null => {
  const redis = getRedis();
  if (!redis) return null;
  const connecting = !everReady && (redis.status === 'wait' || redis.status === 'connecting' || redis.status === 'connect');
  if (redis.status !== 'ready' && !connecting) {
    countRedisFallback('unavailable');
    return null;
  }
  if (Date.now() < bypassUntil) {
    countRedisFallback('bypassed');
    return null;
  }
  return redis;
};

/**
 * Records that a request-path command failed and fell back in-process, and
 * routes the request path around Redis for REQUEST_PATH_BYPASS_MS. An error
 * reply does not: Redis answered at once, so there is no wait to avoid, and
 * bypassing it would give up the shared state of every other command.
 */
export const reportRedisFailure = (operation: string, err: unknown): void => {
  countRedisFallback('error');
  if (Date.now() >= failureLoggedUntil) {
    logger.warn('Redis command failed on the request path; using in-process state', {
      operation,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  failureLoggedUntil = Date.now() + REQUEST_PATH_BYPASS_MS;
  if (!(err instanceof ReplyError)) bypassUntil = failureLoggedUntil;
};

/**
 * Returns a DEDICATED client for pub/sub subscription, or null when Redis is
 * off. A separate connection is mandatory: once an ioredis client enters
 * subscriber mode it can no longer issue ordinary commands, so the shared
 * `getRedis()` client (used for cache GET/SET/PUBLISH) must not be the one that
 * SUBSCRIBEs. `duplicate()` clones the shared client's configuration, keeping
 * the retry/timeout behaviour consistent. Created lazily and cached.
 */
export const getRedisSubscriber = (): Redis | null => {
  if (!isRedisConfigured()) return null;
  if (subscriber) return subscriber;
  const base = getRedis();
  if (!base) return null;
  subscriber = base.duplicate();
  // Once per outage, like the shared client: reconnection now continues for
  // the whole outage (#969), so logging every failed attempt would flood.
  let subscriberErrorLogged = false;
  subscriber.on('error', (err) => {
    if (subscriberErrorLogged) return;
    logger.warn('Redis subscriber connection error', { message: err.message });
    subscriberErrorLogged = true;
  });
  subscriber.on('ready', () => {
    subscriberErrorLogged = false;
  });
  return subscriber;
};

export type RedisHealth = 'connected' | 'degraded' | 'disconnected';

/**
 * Health of the shared connection, answered within HEALTH_PING_TIMEOUT_MS
 * whatever Redis does (#970):
 *
 *   - `disconnected` — unconfigured, or the connection is down (reconnecting);
 *   - `degraded` — connected, but PING did not answer PONG in time: the
 *     frozen case, which used to hang the health check itself;
 *   - `connected` — PING answered.
 */
export const getRedisHealth = async (): Promise<RedisHealth> => {
  const redis = getRedis();
  if (!redis || redis.status !== 'ready') return 'disconnected';
  const pong = await settleWithin<string | null>(redis.ping(), HEALTH_PING_TIMEOUT_MS, null);
  return pong === 'PONG' ? 'connected' : 'degraded';
};

/** Closes both clients on graceful shutdown; no-op when never connected. */
export const closeRedis = async (): Promise<void> => {
  const closers = [subscriber, client].map(async (c) => {
    if (!c) return;
    try {
      await c.quit();
    } catch {
      /* already closed */
    }
  });
  await Promise.all(closers);
  subscriber = null;
  client = null;
  everReady = false;
  bypassUntil = 0;
  failureLoggedUntil = 0;
};
