import { config } from '../config.js';
import { db, json } from '../db/index.js';
import { maskSecrets, sha256 } from '../crypto.js';
import { broadcast } from '../realtime.js';
import { artifactStore } from '../storage/index.js';
import {
  caseDefinitionSchemas, suiteConfigSchema, suiteHooksSchema,
  type ApiDefinition, type BrowserName, type DbDefinition, type HookStep, type ResultStatus,
  type RunStatus, type SuiteConfig, type UiDefinition, type ViewportName,
} from '../types.js';
import { AccountSessions } from './accounts.js';
import { runApi } from './api-runner.js';
import { createTargetDb, runDb, type QueryFn } from './db-runner.js';
import { resolveEnvironment } from './environment.js';
import { runRepoScan } from './repo-scanner.js';
import { interpolate, type Vars } from './interpolate.js';
import { BrowserPool, runUi } from './ui-runner.js';

interface CaseRow {
  id: string; name: string; type: 'api' | 'ui' | 'db' | 'manual' | 'repo'; definition: unknown; position: number;
}
interface WorkItem {
  resultId: string;
  testCase: CaseRow;
  variant: { browser: BrowserName; viewport: ViewportName } | null;
}
interface AttemptOutcome {
  passed: boolean;
  status?: ResultStatus;
  error?: string;
  stack?: string;
  request?: unknown;
  response?: unknown;
  assertions?: unknown[];
  artifacts?: unknown[];
  logs?: string[];
  extracted?: Vars;
}

const RESULT_COLUMNS = `id, run_id, case_id, case_name, case_type, variant, position, status, attempts, duration_ms, error, stack,
  request, response, assertions, artifacts, logs, notes, started_at, finished_at`;

/** Recompute a run's counters from its results and broadcast the new state. */
export async function refreshRun(runId: string, patch: { status?: RunStatus; error?: string | null; finished?: boolean } = {}): Promise<Record<string, unknown> | undefined> {
  const [run] = await db().query(
    `UPDATE runs r SET
        total   = c.total, passed = c.passed, failed = c.failed, flaky = c.flaky, skipped = c.skipped, pending = c.pending,
        status  = COALESCE($2, r.status),
        error   = CASE WHEN $3::boolean THEN $4 ELSE r.error END,
        finished_at = CASE WHEN $5::boolean THEN now() ELSE r.finished_at END,
        duration_ms = CASE WHEN $5::boolean THEN (EXTRACT(EPOCH FROM (now() - COALESCE(r.started_at, r.created_at))) * 1000)::int ELSE r.duration_ms END
      FROM (
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE status = 'passed')::int AS passed,
               count(*) FILTER (WHERE status IN ('failed', 'error'))::int AS failed,
               count(*) FILTER (WHERE status = 'flaky')::int AS flaky,
               count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
               count(*) FILTER (WHERE status = 'pending')::int AS pending
          FROM run_results WHERE run_id = $1
      ) c
      WHERE r.id = $1
      RETURNING r.*`,
    [runId, patch.status ?? null, patch.error !== undefined, patch.error ?? null, patch.finished ?? false],
  );
  if (run) broadcast({ type: 'run.updated', run });
  return run;
}

/** Execute a queued run end to end. Never throws: failures are recorded on the run. */
export async function executeRun(runId: string, signal: AbortSignal): Promise<void> {
  const pool = new BrowserPool();
  let target: { query: QueryFn; close: () => Promise<void> } | undefined;
  let secrets: string[] = [];

  const log = async (message: string, level: 'info' | 'warn' | 'error' | 'debug' = 'info') => {
    const masked = maskSecrets(message, secrets);
    const ts = new Date().toISOString();
    broadcast({ type: 'log', runId, entry: { ts, level, message: masked } });
    await db().query('INSERT INTO run_logs (run_id, level, message, ts) VALUES ($1, $2, $3, $4)', [runId, level, masked, ts]).catch(() => undefined);
  };

  try {
    const [run] = await db().query<{ id: string; suite_id: string; environment_id: string | null; meta: Record<string, unknown> }>(
      'SELECT id, suite_id, environment_id, meta FROM runs WHERE id = $1', [runId],
    );
    if (!run) return;
    const [suite] = await db().query<{ id: string; name: string; config: unknown; hooks: unknown }>(
      'SELECT id, name, config, hooks FROM suites WHERE id = $1', [run.suite_id],
    );
    if (!suite) throw new Error('Suite no longer exists');
    const suiteConfig: SuiteConfig = suiteConfigSchema.parse(suite.config ?? {});
    const hooks = suiteHooksSchema.parse(suite.hooks ?? {});
    const env = await resolveEnvironment(run.environment_id);
    secrets = env.secrets;
    const vars: Vars = { ...env.vars, runId };
    const sessions = new AccountSessions(env.accounts, vars, secrets);

    const cases = await db().query<CaseRow>(
      'SELECT id, name, type, definition, position FROM test_cases WHERE suite_id = $1 AND enabled ORDER BY position, created_at', [suite.id],
    );

    // Expand UI cases into the browser x viewport matrix and pre-create result rows (so the dashboard shows them as queued).
    const items: WorkItem[] = [];
    let position = 0;
    for (const c of cases) {
      const variants: WorkItem['variant'][] = [];
      if (c.type === 'ui') {
        const def = c.definition as Partial<UiDefinition>;
        for (const browser of def.browsers ?? suiteConfig.browsers)
          for (const viewport of def.viewports ?? suiteConfig.viewports) variants.push({ browser, viewport });
      } else variants.push(null);
      for (const variant of variants) {
        const [row] = await db().query<{ id: string }>(
          `INSERT INTO run_results (run_id, case_id, case_name, case_type, variant, position, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'queued') RETURNING id`,
          [runId, c.id, c.name, c.type, variant ? `${variant.browser} · ${variant.viewport}` : '', position++],
        );
        items.push({ resultId: row!.id, testCase: c, variant });
      }
    }

    await db().query(`UPDATE runs SET status = 'running', started_at = now() WHERE id = $1`, [runId]);
    await refreshRun(runId);
    const concurrency = suiteConfig.concurrency ?? config.defaultTestConcurrency;
    await log(`Run started: suite "${suite.name}" on environment "${env.name}" - ${items.length} test(s), concurrency ${concurrency}, retries ${suiteConfig.retries}`);

    target = await createTargetDb(vars);

    // ---- beforeAll hooks --------------------------------------------------
    let hookError: string | undefined;
    for (const step of hooks.beforeAll) {
      const err = await runHook(step, vars, target.query, log, sessions);
      if (err) { hookError = `beforeAll hook "${step.name}" failed: ${err}`; break; }
    }

    if (hookError) {
      await log(hookError, 'error');
      await db().query(`UPDATE run_results SET status = 'skipped', error = $2 WHERE run_id = $1 AND status = 'queued'`, [runId, 'Skipped: beforeAll hook failed']);
    } else {
      await runPool(items, concurrency, async (item) => {
        if (signal.aborted) return;
        await executeItem(item, { runId, suiteId: suite.id, suiteName: suite.name, suiteConfig, vars, secrets, pool, sessions, query: target!.query, log, signal });
      });
    }

    // ---- afterAll hooks (always) --------------------------------------------
    for (const step of hooks.afterAll) {
      const err = await runHook(step, vars, target.query, log, sessions);
      if (err) await log(`afterAll hook "${step.name}" failed: ${err}`, 'warn');
    }

    if (signal.aborted) {
      await db().query(`UPDATE run_results SET status = 'skipped', error = 'Run cancelled' WHERE run_id = $1 AND status IN ('queued', 'running')`, [runId]);
      await refreshRun(runId, { status: 'cancelled', finished: true });
      await log('Run cancelled', 'warn');
      return;
    }
    const final = await refreshRun(runId, { finished: true });
    const failed = Number(final?.failed ?? 0);
    const status: RunStatus = hookError ? 'error' : failed > 0 ? 'failed' : 'passed';
    const done = await refreshRun(runId, { status, error: hookError ?? null });
    await log(`Run finished: ${status.toUpperCase()} - passed ${done?.passed}, failed ${done?.failed}, flaky ${done?.flaky}, skipped ${done?.skipped}, pending manual ${done?.pending} (${done?.duration_ms}ms)`,
      status === 'passed' ? 'info' : 'error');
  } catch (err) {
    console.error(`[run ${runId}] crashed`, err);
    await log(`Run crashed: ${(err as Error).message}`, 'error');
    await db().query(`UPDATE run_results SET status = 'skipped' WHERE run_id = $1 AND status IN ('queued', 'running')`, [runId]).catch(() => undefined);
    await refreshRun(runId, { status: 'error', error: (err as Error).message, finished: true }).catch(() => undefined);
  } finally {
    await pool.closeAll();
    await target?.close().catch(() => undefined);
  }
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) await worker(items[next++]!);
  });
  await Promise.all(lanes);
}

/** Apply an account's API session (headers + variables) to a request definition that sets `as`. */
async function withAccount(def: ApiDefinition, vars: Vars, sessions: AccountSessions): Promise<{ def: ApiDefinition; vars: Vars }> {
  if (!def.as) return { def, vars };
  const s = await sessions.api(def.as);
  return { def: { ...def, headers: { ...s.headers, ...def.headers } }, vars: { ...vars, ...s.vars } };
}

async function runHook(step: HookStep, vars: Vars, query: QueryFn, log: (m: string, l?: 'info' | 'warn' | 'error') => Promise<void>, sessions: AccountSessions): Promise<string | undefined> {
  try {
    if (step.kind === 'sql') {
      const s = interpolate(step, vars);
      await query(s.sql, s.params);
      await log(`hook ✓ ${step.name}`);
      return undefined;
    }
    const { kind: _k, name: _n, ...def } = step;
    const signed = await withAccount(def as ApiDefinition, vars, sessions);
    const out = await runApi(signed.def, signed.vars);
    Object.assign(vars, out.extracted);
    if (!out.passed) return out.error ?? 'request failed';
    await log(`hook ✓ ${step.name} (${out.response?.status}, ${out.response?.durationMs}ms)${Object.keys(out.extracted).length ? ` - extracted ${Object.keys(out.extracted).join(', ')}` : ''}`);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

interface ItemContext {
  runId: string; suiteId: string; suiteName: string; suiteConfig: SuiteConfig; vars: Vars; secrets: string[];
  pool: BrowserPool; sessions: AccountSessions; query: QueryFn; signal: AbortSignal;
  log: (m: string, l?: 'info' | 'warn' | 'error' | 'debug') => Promise<void>;
}

async function executeItem(item: WorkItem, ctx: ItemContext): Promise<void> {
  const { testCase: tc, variant } = item;
  const label = `${tc.name}${variant ? ` [${variant.browser} · ${variant.viewport}]` : ''}`;
  const startedAt = new Date();
  const [running] = await db().query(`UPDATE run_results SET status = 'running', started_at = now() WHERE id = $1 RETURNING ${RESULT_COLUMNS}`, [item.resultId]);
  if (running) broadcast({ type: 'result.updated', runId: ctx.runId, result: running });

  let outcome: AttemptOutcome = { passed: false };
  let attempts = 0;
  // Manual results and repository audits are deterministic: never retried.
  const maxAttempts = tc.type === 'manual' || tc.type === 'repo' ? 1 : ctx.suiteConfig.retries + 1;
  const t0 = performance.now();
  while (attempts < maxAttempts && !ctx.signal.aborted) {
    attempts++;
    outcome = await runAttempt(item, ctx, attempts);
    if (outcome.passed || outcome.status === 'pending') break;
    if (attempts < maxAttempts) await ctx.log(`↻ ${label} failed (attempt ${attempts}/${maxAttempts}): ${outcome.error ?? 'unknown error'} - retrying`, 'warn');
  }
  const durationMs = Math.round(performance.now() - t0);

  if (outcome.extracted) Object.assign(ctx.vars, outcome.extracted);
  const status: ResultStatus = outcome.status ?? (outcome.passed ? (attempts > 1 ? 'flaky' : 'passed') : 'failed');
  const masked = maskSecrets({
    error: outcome.error ?? null, stack: outcome.stack ?? null, request: outcome.request ?? null, response: outcome.response ?? null,
    logs: outcome.logs ?? [], assertions: outcome.assertions ?? [],
  }, ctx.secrets);

  const [saved] = await db().query<Record<string, unknown>>(
    `UPDATE run_results SET status = $2, attempts = $3, duration_ms = $4, error = $5, stack = $6, request = $7::jsonb, response = $8::jsonb,
            assertions = $9::jsonb, artifacts = $10::jsonb, logs = $11::jsonb, started_at = $12, finished_at = now()
      WHERE id = $1 RETURNING ${RESULT_COLUMNS}`,
    [item.resultId, status, attempts, durationMs, masked.error, masked.stack, json(masked.request), json(masked.response),
      json(masked.assertions), json(outcome.artifacts ?? []), json(masked.logs), startedAt],
  );
  if (saved) broadcast({ type: 'result.updated', runId: ctx.runId, result: saved });

  const icon = { passed: '✓', flaky: '⚠', pending: '…', failed: '✗' }[status as string] ?? '•';
  await ctx.log(`${icon} ${label} - ${status}${attempts > 1 ? ` after ${attempts} attempts` : ''} (${durationMs}ms)${status === 'failed' && masked.error ? `: ${masked.error}` : ''}`,
    status === 'failed' ? 'error' : status === 'flaky' ? 'warn' : 'info');

  if (status === 'failed' && ctx.suiteConfig.autoDefects && saved) {
    await upsertDefect(ctx, item, saved, masked).catch((e) => console.error('[defects] failed to record defect', e));
  }
  await refreshRun(ctx.runId);
}

async function runAttempt(item: WorkItem, ctx: ItemContext, attempt: number): Promise<AttemptOutcome> {
  const { testCase: tc } = item;
  const vars = { ...ctx.vars };
  try {
    switch (tc.type) {
      case 'api': {
        const signed = await withAccount(caseDefinitionSchemas.api.parse(tc.definition), vars, ctx.sessions);
        const out = await runApi(signed.def, signed.vars);
        return { ...out, logs: [`${out.request.method} ${out.request.url} → ${out.response?.status ?? 'no response'} (${out.response?.durationMs ?? '-'}ms)`] };
      }
      case 'db': {
        const def: DbDefinition = caseDefinitionSchemas.db.parse(tc.definition);
        const out = await runDb(def, vars, ctx.query);
        return { ...out, logs: [`SQL returned ${out.response?.rowCount ?? 0} row(s) in ${out.response?.durationMs ?? '-'}ms`] };
      }
      case 'ui': {
        const def = caseDefinitionSchemas.ui.parse(tc.definition);
        const variant = item.variant!;
        const sub = `runs/${ctx.runId}/${item.resultId}-${attempt}`;
        const out = await runUi(def, {
          pool: ctx.pool, sessions: ctx.sessions, browser: variant.browser, viewport: variant.viewport, vars,
          store: artifactStore(), artifactPrefix: sub,
          recordVideo: ctx.suiteConfig.recordVideo, log: () => undefined,
        });
        return { passed: out.passed, error: out.error, stack: out.stack, artifacts: out.artifacts, logs: out.logs,
          request: { browser: variant.browser, viewport: variant.viewport, steps: def.steps.length }, response: out.finalUrl ? { finalUrl: out.finalUrl } : undefined };
      }
      case 'repo': {
        const out = await runRepoScan(caseDefinitionSchemas.repo.parse(tc.definition), vars, ctx.signal);
        return { passed: out.passed, error: out.error, request: out.request, response: out.response, assertions: out.assertions, logs: out.logs };
      }
      case 'manual':
        caseDefinitionSchemas.manual.parse(tc.definition);
        return { passed: false, status: 'pending', logs: ['Manual test - awaiting a tester to record the result'] };
    }
  } catch (err) {
    const e = err as Error;
    const msg = e.name === 'ZodError' ? `Invalid test definition: ${e.message}` : e.message;
    return { passed: false, error: msg, stack: e.stack };
  }
}

async function upsertDefect(ctx: ItemContext, item: WorkItem, result: Record<string, unknown>, masked: { error: string | null; stack: string | null; request: unknown; response: unknown }): Promise<void> {
  const fingerprint = sha256(`${item.testCase.id}|${result.variant ?? ''}`);
  const screenshot = (result.artifacts as { kind: string; path: string }[]).find((a) => a.kind === 'screenshot')?.path ?? null;
  const [existing] = await db().query<{ id: string }>(
    `SELECT id FROM defects WHERE fingerprint = $1 AND status IN ('open', 'in_progress') ORDER BY created_at DESC LIMIT 1`, [fingerprint],
  );
  if (existing) {
    await db().query(
      `UPDATE defects SET occurrences = occurrences + 1, run_id = $2, result_id = $3, description = $4, stack = $5,
              request = $6::jsonb, response = $7::jsonb, screenshot = COALESCE($8, screenshot), updated_at = now() WHERE id = $1`,
      [existing.id, ctx.runId, result.id, masked.error ?? '', masked.stack, json(masked.request), json(masked.response), screenshot],
    );
    return;
  }
  const title = `${item.testCase.name}${result.variant ? ` (${result.variant})` : ''} failed`;
  const severity = item.testCase.type === 'ui' ? 'major' : 'critical';
  await db().query(
    `INSERT INTO defects (title, description, severity, fingerprint, suite_id, case_id, run_id, result_id, stack, request, response, screenshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)`,
    [`[${ctx.suiteName}] ${title}`, masked.error ?? '', severity, fingerprint, ctx.suiteId, item.testCase.id, ctx.runId, result.id,
      masked.stack, json(masked.request), json(masked.response), screenshot],
  );
  await ctx.log(`🐞 Defect logged for ${title}`, 'warn');
}
