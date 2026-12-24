/**
 * What a request gets when Redis goes away under the REAL BullMQ (#970).
 *
 * BullMQ's connection waits for Redis for as long as it takes, and the request
 * waited with it. Only the library shows that, so it runs here against the real
 * Redis, through a relay this suite can freeze or take down without touching
 * the other users of that Redis.
 *
 * Requires Redis at REDIS_URL, like optimizationQueue.redis.integration.test.ts.
 *
 * @author Luca Ostinelli
 */

import net from 'net';

// Far outside any id a real schedule gets, and the other suite's.
const RUN = { scheduleId: 987_654_400, createdBy: 1 };

let state: 'up' | 'frozen' | 'down' = 'up';
const sockets = new Set<net.Socket>();
let relay: net.Server;
let queue: typeof import('../services/OptimizationQueue');
let answerMs: number;

/** Every change drops the open connections, except freezing: a frozen Redis keeps them and says nothing. */
const setRedis = (next: typeof state): void => {
  state = next;
  if (next !== 'frozen') sockets.forEach((socket) => socket.destroy());
};

const startRelay = async (target: URL): Promise<number> => {
  relay = net.createServer((client) => {
    if (state === 'down') return void client.destroy();
    const redis = net.connect(Number(target.port || 6379), target.hostname);
    for (const [from, to] of [[client, redis], [redis, client]]) {
      sockets.add(from);
      from.on('data', (chunk) => state === 'up' && to.write(chunk));
      from.on('error', () => undefined);
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  return (relay.address() as net.AddressInfo).port;
};

beforeAll(async () => {
  if (!process.env.REDIS_URL) throw new Error('REDIS_URL must point at a reachable Redis for this suite');
  const url = new URL(process.env.REDIS_URL);
  const port = await startRelay(new URL(url));
  url.hostname = '127.0.0.1';
  url.port = String(port);
  process.env.REDIS_URL = url.toString();
  process.env.REDIS_ENABLED = 'true';
  queue = require('../services/OptimizationQueue');
  answerMs = queue.QUEUE_ANSWER_MS;
});

afterAll(async () => {
  await queue.closeOptimizationQueue();
  await require('../config/redis').closeRedis();
  setRedis('down');
  await new Promise((resolve) => relay.close(resolve));
});

/** The status once Redis answers again; the connection waits a while between attempts. */
const statusOnceBack = async (): Promise<unknown> => {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      return await queue.getOptimizationStatus(RUN.scheduleId);
    } catch {
      // Not back yet: that took QUEUE_ANSWER_MS.
    }
  }
  throw new Error('the queue never answered again');
};

describe.each(['frozen', 'down'] as const)('while Redis is %s', (outage) => {
  it('requests are answered in time, and the queue works again afterwards', async () => {
    setRedis('up');
    await expect(statusOnceBack()).resolves.toBeNull();
    setRedis(outage);

    const started = Date.now();
    const [status, cancelled, enqueued] = await Promise.allSettled([
      queue.getOptimizationStatus(RUN.scheduleId),
      queue.cancelOptimization(RUN.scheduleId),
      queue.enqueueOptimization(RUN),
    ]);
    expect(Date.now() - started).toBeLessThan(answerMs + 1_500);
    expect(status).toMatchObject({ status: 'rejected', reason: { status: 503 } });
    expect(cancelled).toMatchObject({ status: 'rejected', reason: { status: 503 } });
    // Null: the caller runs it in process.
    expect(enqueued).toEqual({ status: 'fulfilled', value: null });

    setRedis('up');
    // So nothing may turn up in the queue behind the caller's back.
    await expect(statusOnceBack()).resolves.toBeNull();
    await expect(queue.enqueueOptimization(RUN)).resolves.toEqual(expect.any(String));
    await expect(queue.cancelOptimization(RUN.scheduleId)).resolves.toBe('removed');
  }, 90_000);
});
