import { Redis } from 'ioredis';
import { config } from './config.js';

/** Redis keys and channels shared by the API and the Playwright workers. */
export const KEYS = {
  /** List of run ids waiting for a worker (LPUSH by the API, BRPOP by workers). */
  runQueue: 'qh:runs:queue',
  /** Pub/sub channel: run id to abort. */
  cancel: 'qh:runs:cancel',
  /** Pub/sub channel: realtime events (worker → API → WebSocket clients). */
  events: 'qh:events',
  /** Hash: worker id → JSON heartbeat `{ capacity, ts }`. */
  workers: 'qh:workers',
  /** Short-lived lock so only one worker recovers orphaned runs at a time. */
  recoverLock: 'qh:runs:recover-lock',
  /** List of PDF render jobs (the API has no browser; workers render PDFs). */
  pdfJobs: 'qh:pdf:jobs',
  pdfResult: (id: string) => `qh:pdf:result:${id}`,
} as const;

/** A worker whose heartbeat is older than this is considered dead. */
export const WORKER_TTL_MS = 30_000;

export const redisEnabled = (): boolean => Boolean(config.redisUrl);

let shared: Redis | undefined;
const extra = new Set<Redis>();

/** Shared connection for ordinary commands and PUBLISH. */
export function redis(): Redis {
  if (!config.redisUrl) throw new Error('REDIS_URL is not configured');
  shared ??= new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  return shared;
}

/** A dedicated connection, required for blocking commands (BRPOP) and SUBSCRIBE. Closed by closeRedis(). */
export function newRedisConnection(): Redis {
  if (!config.redisUrl) throw new Error('REDIS_URL is not configured');
  const conn = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  extra.add(conn);
  conn.once('end', () => extra.delete(conn));
  return conn;
}

export async function closeRedis(): Promise<void> {
  for (const c of extra) c.disconnect();
  extra.clear();
  await shared?.quit().catch(() => undefined);
  shared = undefined;
}

/** Sum of the run capacity of workers with a fresh heartbeat. */
export async function liveWorkers(): Promise<Map<string, { capacity: number; ts: number }>> {
  const all = await redis().hgetall(KEYS.workers);
  const live = new Map<string, { capacity: number; ts: number }>();
  for (const [id, raw] of Object.entries(all)) {
    try {
      const hb = JSON.parse(raw) as { capacity: number; ts: number };
      if (Date.now() - hb.ts < WORKER_TTL_MS) live.set(id, hb);
    } catch { /* ignore malformed entries */ }
  }
  return live;
}
