import { Router } from 'express';
import { z } from 'zod';
import { canWrite } from '../auth/index.js';
import { db } from '../db/index.js';
import { createRun } from '../engine/queue.js';
import { HttpError, notFound, parse, uuidParam } from '../http.js';
import { CATEGORIES } from '../types.js';

/**
 * CI/CD integration. Authenticate with an API token: `Authorization: Bearer qht_...`.
 *
 *   POST /api/ci/trigger   { suites?: ["<id or name>"], category?: "backend", categories?: ["e2e", ...], environment?: "<id or name>", meta?: { commit, branch, ... } }
 *   GET  /api/ci/runs/:id  -> run summary (poll until status is final)
 */
export const ciRouter = Router();

const triggerSchema = z.object({
  suites: z.array(z.string().min(1)).optional(),
  category: z.enum(CATEGORIES).optional(),
  categories: z.array(z.enum(CATEGORIES)).optional(),
  environment: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).default({}),
}).refine((b) => b.suites?.length || b.category || b.categories?.length, { message: 'Provide "suites" and/or "category"/"categories"' });

ciRouter.post('/trigger', canWrite, async (req, res) => {
  const body = parse(triggerSchema, req.body);

  let environmentId: string | null = null;
  if (body.environment) {
    const [env] = await db().query<{ id: string }>('SELECT id FROM environments WHERE id::text = $1 OR lower(name) = lower($1)', [body.environment]);
    if (!env) throw new HttpError(404, `Environment "${body.environment}" not found`);
    environmentId = env.id;
  }

  const suiteIds = new Set<string>();
  for (const ref of body.suites ?? []) {
    const [s] = await db().query<{ id: string }>('SELECT id FROM suites WHERE id::text = $1 OR lower(name) = lower($1)', [ref]);
    if (!s) throw new HttpError(404, `Suite "${ref}" not found`);
    suiteIds.add(s.id);
  }
  const categories = [...(body.categories ?? []), ...(body.category ? [body.category] : [])];
  if (categories.length) {
    (await db().query<{ id: string }>('SELECT id FROM suites WHERE category = ANY($1::text[]) ORDER BY name', [categories])).forEach((s) => suiteIds.add(s.id));
  }
  if (!suiteIds.size) throw new HttpError(404, 'No matching suites');

  const trigger = req.user!.via === 'api_token' ? 'ci' : 'webhook';
  const runs = [];
  for (const suiteId of suiteIds) {
    const run = await createRun({ suiteId, environmentId, trigger, userId: req.user!.id, meta: body.meta });
    runs.push({ id: run.id, suite: run.suite_name, status: run.status });
  }
  res.status(202).json({ runs });
});

ciRouter.get('/runs/:id', async (req, res) => {
  const [run] = await db().query(
    'SELECT id, suite_name, status, total, passed, failed, flaky, skipped, pending, duration_ms, error, created_at, finished_at FROM runs WHERE id = $1',
    [uuidParam(req)],
  );
  if (!run) throw notFound('Run');
  const failures = await db().query(
    `SELECT case_name, variant, error FROM run_results WHERE run_id = $1 AND status IN ('failed', 'error') ORDER BY position`, [uuidParam(req)],
  );
  res.json({ ...run, failures });
});
