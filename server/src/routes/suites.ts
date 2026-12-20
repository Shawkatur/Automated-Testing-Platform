import { Router } from 'express';
import { z } from 'zod';
import { canWrite } from '../auth/index.js';
import { db, json } from '../db/index.js';
import { createRun } from '../engine/queue.js';
import { HttpError, notFound, parse, uuidParam } from '../http.js';
import { CASE_TYPES, CATEGORIES, caseDefinitionSchemas, suiteConfigSchema, suiteHooksSchema } from '../types.js';

export const suitesRouter = Router();

suitesRouter.get('/', async (req, res) => {
  const category = typeof req.query.category === 'string' && (CATEGORIES as readonly string[]).includes(req.query.category) ? req.query.category : null;
  res.json(await db().query(
    `SELECT s.*,
            (SELECT count(*)::int FROM test_cases c WHERE c.suite_id = s.id) AS case_count,
            (SELECT row_to_json(r) FROM (
                SELECT id, status, total, passed, failed, flaky, duration_ms, created_at FROM runs
                 WHERE suite_id = s.id ORDER BY created_at DESC LIMIT 1) r) AS last_run
       FROM suites s WHERE $1::text IS NULL OR s.category = $1 ORDER BY s.category, s.name`,
    [category],
  ));
});

suitesRouter.get('/:id', async (req, res) => {
  const id = uuidParam(req);
  const [suite] = await db().query('SELECT * FROM suites WHERE id = $1', [id]);
  if (!suite) throw notFound('Suite');
  const cases = await db().query('SELECT * FROM test_cases WHERE suite_id = $1 ORDER BY position, created_at', [id]);
  res.json({ ...suite, cases });
});

const suiteSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(5000).default(''),
  category: z.enum(CATEGORIES),
  config: suiteConfigSchema.default(suiteConfigSchema.parse({})),
  hooks: suiteHooksSchema.default({ beforeAll: [], afterAll: [] }),
});

suitesRouter.post('/', canWrite, async (req, res) => {
  const body = parse(suiteSchema, req.body);
  const [suite] = await db().query(
    'INSERT INTO suites (name, description, category, config, hooks, created_by) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6) RETURNING *',
    [body.name, body.description, body.category, json(body.config), json(body.hooks), req.user!.id],
  );
  res.status(201).json({ ...suite, cases: [] });
});

suitesRouter.put('/:id', canWrite, async (req, res) => {
  const id = uuidParam(req);
  const body = parse(suiteSchema, req.body);
  const [suite] = await db().query(
    `UPDATE suites SET name = $2, description = $3, category = $4, config = $5::jsonb, hooks = $6::jsonb, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, body.name, body.description, body.category, json(body.config), json(body.hooks)],
  );
  if (!suite) throw notFound('Suite');
  res.json(suite);
});

suitesRouter.delete('/:id', canWrite, async (req, res) => {
  await db().query('DELETE FROM suites WHERE id = $1', [uuidParam(req)]);
  res.status(204).end();
});

suitesRouter.post('/:id/run', canWrite, async (req, res) => {
  const { environmentId } = parse(z.object({ environmentId: z.string().uuid().nullish() }), req.body ?? {});
  const run = await createRun({ suiteId: uuidParam(req), environmentId, trigger: 'manual', userId: req.user!.id });
  res.status(202).json(run);
});

// ---- Test cases ---------------------------------------------------------------
const caseSchema = z.object({
  name: z.string().min(1).max(300),
  description: z.string().max(5000).default(''),
  type: z.enum(CASE_TYPES),
  definition: z.unknown(),
  enabled: z.boolean().default(true),
});

/** Validate a definition against the schema for its type, returning the normalised definition. */
export function validateDefinition(type: (typeof CASE_TYPES)[number], definition: unknown): unknown {
  const res = caseDefinitionSchemas[type].safeParse(definition);
  if (!res.success) {
    throw new HttpError(400, `Invalid ${type} test definition`, res.error.issues.map((i) => ({ path: `definition.${i.path.join('.')}`, message: i.message })));
  }
  return res.data;
}

suitesRouter.post('/:id/cases', canWrite, async (req, res) => {
  const suiteId = uuidParam(req);
  const body = parse(caseSchema, req.body);
  const definition = validateDefinition(body.type, body.definition);
  const [tc] = await db().query(
    `INSERT INTO test_cases (suite_id, name, description, type, definition, enabled, position)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, COALESCE((SELECT max(position) + 1 FROM test_cases WHERE suite_id = $1), 0)) RETURNING *`,
    [suiteId, body.name, body.description, body.type, json(definition), body.enabled],
  );
  res.status(201).json(tc);
});

suitesRouter.put('/:id/cases/order', canWrite, async (req, res) => {
  const suiteId = uuidParam(req);
  const { ids } = parse(z.object({ ids: z.array(z.string().uuid()) }), req.body);
  for (const [i, caseId] of ids.entries()) {
    await db().query('UPDATE test_cases SET position = $3 WHERE id = $1 AND suite_id = $2', [caseId, suiteId, i]);
  }
  res.status(204).end();
});

export const casesRouter = Router();

casesRouter.put('/:id', canWrite, async (req, res) => {
  const id = uuidParam(req);
  const body = parse(caseSchema, req.body);
  const definition = validateDefinition(body.type, body.definition);
  const [tc] = await db().query(
    `UPDATE test_cases SET name = $2, description = $3, type = $4, definition = $5::jsonb, enabled = $6, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, body.name, body.description, body.type, json(definition), body.enabled],
  );
  if (!tc) throw notFound('Test case');
  res.json(tc);
});

casesRouter.patch('/:id', canWrite, async (req, res) => {
  const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
  const [tc] = await db().query('UPDATE test_cases SET enabled = $2, updated_at = now() WHERE id = $1 RETURNING *', [uuidParam(req), enabled]);
  if (!tc) throw notFound('Test case');
  res.json(tc);
});

casesRouter.delete('/:id', canWrite, async (req, res) => {
  await db().query('DELETE FROM test_cases WHERE id = $1', [uuidParam(req)]);
  res.status(204).end();
});

/** History of one case across runs - powers the per-case trend & flakiness view. */
casesRouter.get('/:id/history', async (req, res) => {
  res.json(await db().query(
    `SELECT rr.id, rr.run_id, rr.status, rr.duration_ms, rr.variant, rr.error, r.created_at
       FROM run_results rr JOIN runs r ON r.id = rr.run_id WHERE rr.case_id = $1 ORDER BY r.created_at DESC LIMIT 50`,
    [uuidParam(req)],
  ));
});
