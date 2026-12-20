/**
 * Playwright worker: pulls run ids from Redis, executes them (API, DB and browser tests) and renders PDF reports.
 * Results go to PostgreSQL, artifacts to the artifact store, live events to Redis pub/sub (relayed by the API).
 *
 *   REDIS_URL=redis://... DATABASE_URL=postgres://... node dist/worker.js
 */
import { utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';
import { closeDb, db, initDb } from './db/index.js';
import { executeRun } from './engine/executor.js';
import { broadcast } from './realtime.js';
import { closeRedis, KEYS, liveWorkers, newRedisConnection, redis } from './redis.js';
import { htmlToPdf } from './reports/index.js';
import type { PdfJob, PdfReply } from './reports/pdf-remote.js';

/** Touched every few seconds; the container healthcheck fails when it goes stale. */
export const HEARTBEAT_FILE = join(tmpdir(), 'qh-worker-heartbeat');
const HEARTBEAT_MS = 10_000;
const POP_TIMEOUT_S = 5;

const workerId = `${hostname()}-${process.pid}`;
const active = new Map<string, AbortController>();
let stopping = false;

async function heartbeat(): Promise<void> {
  await redis().hset(KEYS.workers, workerId, JSON.stringify({ capacity: config.runConcurrency, ts: Date.now() }));
  const now = new Date();
  await utimes(HEARTBEAT_FILE, now, now).catch(() => writeFile(HEARTBEAT_FILE, ''));
}

/**
 * Runs claimed by workers that are no longer alive: running → error, claimed-but-not-started → back to the queue.
 * Unclaimed queued runs missing from the Redis list (e.g. Redis was wiped) are pushed again.
 */
async function recoverOrphans(): Promise<void> {
  if (!(await redis().set(KEYS.recoverLock, workerId, 'EX', 60, 'NX'))) return;
  try {
    const live = await liveWorkers();
    const claimed = await db().query<{ id: string; status: string; worker_id: string }>(
      `SELECT id, status, worker_id FROM runs WHERE status IN ('queued', 'running') AND worker_id IS NOT NULL`,
    );
    for (const run of claimed.filter((r) => !live.has(r.worker_id))) {
      if (run.status === 'running') {
        await db().query(`UPDATE run_results SET status = 'skipped', error = 'Interrupted: worker stopped' WHERE run_id = $1 AND status IN ('queued', 'running')`, [run.id]);
        const [row] = await db().query(
          `UPDATE runs SET status = 'error', error = 'Interrupted: the worker executing this run stopped', finished_at = now() WHERE id = $1 AND status = 'running' RETURNING *`, [run.id],
        );
        if (row) broadcast({ type: 'run.updated', run: row });
        console.warn(`[worker] run ${run.id} of dead worker ${run.worker_id} marked as error`);
      } else {
        await db().query(`UPDATE runs SET worker_id = NULL WHERE id = $1 AND status = 'queued'`, [run.id]);
      }
    }
    const queued = await db().query<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued' AND worker_id IS NULL ORDER BY created_at`);
    const listed = new Set(await redis().lrange(KEYS.runQueue, 0, -1));
    const missing = queued.map((r) => r.id).filter((id) => !listed.has(id));
    if (missing.length) {
      await redis().rpush(KEYS.runQueue, ...missing); // RPUSH = front of the queue (workers BRPOP from the right)
      console.log(`[worker] re-queued ${missing.length} run(s)`);
    }
  } finally {
    await redis().del(KEYS.recoverLock);
  }
}

/** One lane executes one run at a time; RUN_CONCURRENCY lanes per worker. */
async function runLane(lane: number): Promise<void> {
  const conn = newRedisConnection();
  while (!stopping) {
    let runId: string | undefined;
    try {
      runId = (await conn.brpop(KEYS.runQueue, POP_TIMEOUT_S))?.[1];
    } catch (err) {
      if (stopping) break;
      console.error(`[worker] lane ${lane}: queue read failed:`, (err as Error).message);
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    if (!runId) continue;
    // Register before claiming so a cancel published right after the claim is not missed.
    const ctrl = new AbortController();
    active.set(runId, ctrl);
    // Claim atomically in PostgreSQL; duplicates or runs cancelled while queued are skipped.
    const [claimed] = await db().query<{ id: string }>(
      `UPDATE runs SET worker_id = $2 WHERE id = $1 AND status = 'queued' AND worker_id IS NULL RETURNING id`, [runId, workerId],
    ).catch((err: Error) => { console.error(`[worker] could not claim run ${runId}:`, err.message); return []; });
    if (!claimed) { active.delete(runId); continue; }
    console.log(`[worker] lane ${lane}: executing run ${runId}`);
    try {
      await executeRun(runId, ctrl.signal);
    } finally {
      active.delete(runId);
    }
  }
  conn.disconnect();
}

/** Renders PDF reports for the API, which ships without a browser. */
async function pdfLane(): Promise<void> {
  const conn = newRedisConnection();
  while (!stopping) {
    let raw: string | undefined;
    try {
      raw = (await conn.brpop(KEYS.pdfJobs, POP_TIMEOUT_S))?.[1];
    } catch {
      if (stopping) break;
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    if (!raw) continue;
    let reply: PdfReply;
    let job: PdfJob | undefined;
    try {
      job = JSON.parse(raw) as PdfJob;
      reply = { ok: true, pdf: (await htmlToPdf(job.html)).toString('base64') };
    } catch (err) {
      reply = { ok: false, error: (err as Error).message.split('\n')[0] ?? 'PDF rendering failed' };
    }
    if (job?.id) {
      const key = KEYS.pdfResult(job.id);
      await redis().multi().lpush(key, JSON.stringify(reply)).expire(key, 120).exec();
    }
  }
  conn.disconnect();
}

async function main(): Promise<void> {
  if (!config.redisUrl) throw new Error('The worker needs REDIS_URL (and DATABASE_URL) - without Redis, runs execute inside the API process');
  if (!config.databaseUrl) throw new Error('The worker needs DATABASE_URL: it must share the PostgreSQL database with the API');
  await initDb();
  await heartbeat();
  const beat = setInterval(() => { heartbeat().catch((e: Error) => console.error('[worker] heartbeat failed:', e.message)); }, HEARTBEAT_MS);
  await recoverOrphans();
  const recover = setInterval(() => { recoverOrphans().catch((e: Error) => console.error('[worker] recovery failed:', e.message)); }, 60_000);

  const cancelSub = newRedisConnection();
  cancelSub.on('message', (_channel: string, runId: string) => active.get(runId)?.abort());
  await cancelSub.subscribe(KEYS.cancel);

  console.log(`[worker] ${workerId} ready: ${config.runConcurrency} run lane(s), artifacts in "${config.artifactStorage}" storage`);
  const lanes = [...Array.from({ length: config.runConcurrency }, (_, i) => runLane(i + 1)), pdfLane()];

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${signal} received - finishing ${active.size} active run(s)`);
    // Give active runs time to finish (compose stop_grace_period is 30s), then abort them.
    const drained = Promise.all(lanes);
    const timedOut = await Promise.race([drained.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 20_000))]);
    if (timedOut) {
      active.forEach((c) => c.abort());
      await Promise.race([drained, new Promise((r) => setTimeout(r, 5_000))]);
    }
    clearInterval(beat);
    clearInterval(recover);
    await redis().hdel(KEYS.workers, workerId).catch(() => undefined);
    await closeRedis();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
