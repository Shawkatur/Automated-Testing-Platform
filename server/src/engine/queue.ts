import { config } from '../config.js';
import { db, json } from '../db/index.js';
import { HttpError } from '../http.js';
import { broadcast } from '../realtime.js';
import { KEYS, liveWorkers, redis, redisEnabled } from '../redis.js';
import { executeRun } from './executor.js';

export interface QueueStats { waiting: number; active: number; capacity: number; workers?: number }

export interface RunQueue {
  enqueue(runId: string): Promise<void>;
  /** Cancel a queued or running run. Returns false when the run is neither queued nor running. */
  cancel(runId: string): Promise<boolean>;
  stats(): Promise<QueueStats>;
  /** Resolves when this process has nothing queued or running (used by tests and graceful shutdown). */
  idle(): Promise<void>;
}

/**
 * In-process run queue (no REDIS_URL): up to RUN_CONCURRENCY runs execute inside the API process; inside each run,
 * test cases execute in parallel according to the suite's concurrency setting.
 */
class LocalRunQueue implements RunQueue {
  private readonly waiting: string[] = [];
  private readonly active = new Map<string, AbortController>();
  private readonly idleWaiters: (() => void)[] = [];

  async enqueue(runId: string): Promise<void> {
    this.waiting.push(runId);
    this.pump();
  }

  async cancel(runId: string): Promise<boolean> {
    const idx = this.waiting.indexOf(runId);
    if (idx >= 0) {
      this.waiting.splice(idx, 1);
      const [run] = await db().query(`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1 RETURNING *`, [runId]);
      if (run) broadcast({ type: 'run.updated', run });
      this.notifyIdle();
      return true;
    }
    const ctrl = this.active.get(runId);
    if (ctrl) { ctrl.abort(); return true; }
    return false;
  }

  async stats(): Promise<QueueStats> {
    return { waiting: this.waiting.length, active: this.active.size, capacity: config.runConcurrency };
  }

  idle(): Promise<void> {
    if (!this.waiting.length && !this.active.size) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private notifyIdle(): void {
    if (this.waiting.length || this.active.size) return;
    this.idleWaiters.splice(0).forEach((r) => r());
  }

  private pump(): void {
    while (this.active.size < config.runConcurrency && this.waiting.length) {
      const runId = this.waiting.shift()!;
      const ctrl = new AbortController();
      this.active.set(runId, ctrl);
      void executeRun(runId, ctrl.signal).finally(() => {
        this.active.delete(runId);
        this.pump();
        this.notifyIdle();
      });
    }
  }
}

/**
 * API side of Redis mode: runs are pushed onto a Redis list and executed by Playwright worker processes
 * (src/worker.ts). PostgreSQL stays the source of truth: a worker claims a run by setting runs.worker_id.
 */
class RedisRunQueue implements RunQueue {
  async enqueue(runId: string): Promise<void> {
    await redis().lpush(KEYS.runQueue, runId);
  }

  async cancel(runId: string): Promise<boolean> {
    // Not yet claimed by a worker: cancel directly (a worker that pops it later will fail to claim it).
    const [run] = await db().query(
      `UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status = 'queued' AND worker_id IS NULL RETURNING *`, [runId],
    );
    if (run) {
      broadcast({ type: 'run.updated', run });
      await redis().lrem(KEYS.runQueue, 0, runId);
      return true;
    }
    const [active] = await db().query<{ id: string }>(`SELECT id FROM runs WHERE id = $1 AND status IN ('queued', 'running')`, [runId]);
    if (!active) return false;
    await redis().publish(KEYS.cancel, runId);
    return true;
  }

  async stats(): Promise<QueueStats> {
    const [waiting, [counts], workers] = await Promise.all([
      redis().llen(KEYS.runQueue),
      db().query<{ active: number }>(`SELECT count(*)::int AS active FROM runs WHERE status = 'running'`),
      liveWorkers(),
    ]);
    const capacity = [...workers.values()].reduce((n, w) => n + w.capacity, 0);
    return { waiting, active: counts?.active ?? 0, capacity, workers: workers.size };
  }

  async idle(): Promise<void> { /* runs execute in the workers, nothing to drain in the API process */ }
}

export const runQueue: RunQueue = redisEnabled() ? new RedisRunQueue() : new LocalRunQueue();

export interface CreateRunInput {
  suiteId: string;
  environmentId?: string | null;
  trigger?: 'manual' | 'ci' | 'webhook' | 'schedule';
  userId?: string | null;
  meta?: Record<string, unknown>;
}

/** Create a run record and queue it for execution. */
export async function createRun(input: CreateRunInput): Promise<Record<string, unknown>> {
  const [suite] = await db().query<{ id: string; name: string; category: string; default_env: string | null }>(
    "SELECT id, name, category, config->>'environmentId' AS default_env FROM suites WHERE id = $1", [input.suiteId],
  );
  if (!suite) throw new HttpError(404, 'Suite not found');
  let env: { id: string; name: string } | undefined;
  if (input.environmentId) {
    [env] = await db().query<{ id: string; name: string }>('SELECT id, name FROM environments WHERE id = $1', [input.environmentId]);
    if (!env) throw new HttpError(404, 'Environment not found');
  } else {
    // The suite's default environment (if it still exists), else the oldest environment.
    [env] = await db().query<{ id: string; name: string }>(
      'SELECT id, name FROM environments ORDER BY (id::text = $1) DESC, created_at LIMIT 1', [suite.default_env ?? ''],
    );
  }
  const [run] = await db().query<Record<string, unknown> & { id: string }>(
    `INSERT INTO runs (suite_id, suite_name, category, environment_id, environment_name, status, trigger, triggered_by, meta)
     VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8::jsonb) RETURNING *`,
    [suite.id, suite.name, suite.category, env?.id ?? null, env?.name ?? '(none)', input.trigger ?? 'manual', input.userId ?? null, json(input.meta ?? {})],
  );
  broadcast({ type: 'run.updated', run: run! });
  await runQueue.enqueue(run!.id);
  return run!;
}

/** In-process mode, on boot: runs interrupted by a restart are marked as errored, queued ones are re-queued. (Worker mode: see worker.ts.) */
export async function recoverRuns(): Promise<void> {
  await db().query(`UPDATE run_results SET status = 'skipped', error = 'Interrupted by server restart'
                     WHERE status IN ('queued', 'running') AND run_id IN (SELECT id FROM runs WHERE status = 'running')`);
  await db().query(`UPDATE runs SET status = 'error', error = 'Interrupted by server restart', finished_at = now() WHERE status = 'running'`);
  const queued = await db().query<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued' ORDER BY created_at`);
  for (const r of queued) await runQueue.enqueue(r.id);
}
