import { Router } from 'express';
import { z } from 'zod';
import { canWrite } from '../auth/index.js';
import { db, json } from '../db/index.js';
import { notFound, parse, uuidParam } from '../http.js';

export const defectsRouter = Router();

const SEVERITIES = ['critical', 'major', 'minor', 'trivial'] as const;
const STATUSES = ['open', 'in_progress', 'resolved', 'closed', 'wont_fix'] as const;

defectsRouter.get('/', async (req, res) => {
  const q = parse(z.object({
    status: z.string().optional(), severity: z.string().optional(), suiteId: z.string().uuid().optional(), q: z.string().optional(),
  }), req.query);
  res.json(await db().query(
    `SELECT d.id, d.title, d.severity, d.status, d.occurrences, d.suite_id, d.case_id, d.run_id, d.result_id, d.screenshot, d.assignee,
            d.created_at, d.updated_at, s.name AS suite_name, s.category
       FROM defects d LEFT JOIN suites s ON s.id = d.suite_id
      WHERE ($1::text IS NULL OR d.status = ANY(string_to_array($1, ',')))
        AND ($2::text IS NULL OR d.severity = $2)
        AND ($3::uuid IS NULL OR d.suite_id = $3)
        AND ($4::text IS NULL OR d.title ILIKE '%' || $4 || '%')
      ORDER BY CASE d.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
               CASE d.severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 WHEN 'minor' THEN 2 ELSE 3 END, d.updated_at DESC`,
    [q.status ?? null, q.severity ?? null, q.suiteId ?? null, q.q ?? null],
  ));
});

defectsRouter.get('/:id', async (req, res) => {
  const [d] = await db().query(
    `SELECT d.*, s.name AS suite_name, u.name AS created_by_name FROM defects d
       LEFT JOIN suites s ON s.id = d.suite_id LEFT JOIN users u ON u.id = d.created_by WHERE d.id = $1`,
    [uuidParam(req)],
  );
  if (!d) throw notFound('Defect');
  res.json(d);
});

const createSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(20_000).default(''),
  severity: z.enum(SEVERITIES).default('major'),
  assignee: z.string().max(200).nullish(),
  resultId: z.string().uuid().nullish(),
});

/** Log a defect manually, optionally from a run result (copies stack, payloads and screenshot). */
defectsRouter.post('/', canWrite, async (req, res) => {
  const body = parse(createSchema, req.body);
  let ctx: Record<string, unknown> = {};
  if (body.resultId) {
    const [r] = await db().query<Record<string, unknown>>(
      `SELECT rr.id, rr.run_id, rr.case_id, rr.stack, rr.request, rr.response, rr.artifacts, r.suite_id
         FROM run_results rr JOIN runs r ON r.id = rr.run_id WHERE rr.id = $1`, [body.resultId],
    );
    if (!r) throw notFound('Result');
    ctx = r;
  }
  const screenshot = ((ctx.artifacts as { kind: string; path: string }[] | undefined) ?? []).find((a) => a.kind === 'screenshot')?.path ?? null;
  const [d] = await db().query(
    `INSERT INTO defects (title, description, severity, assignee, suite_id, case_id, run_id, result_id, stack, request, response, screenshot, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13) RETURNING *`,
    [body.title, body.description, body.severity, body.assignee ?? null, ctx.suite_id ?? null, ctx.case_id ?? null, ctx.run_id ?? null,
      ctx.id ?? null, ctx.stack ?? null, json(ctx.request ?? null), json(ctx.response ?? null), screenshot, req.user!.id],
  );
  res.status(201).json(d);
});

defectsRouter.patch('/:id', canWrite, async (req, res) => {
  const body = parse(z.object({
    title: z.string().min(1).max(300).optional(), description: z.string().max(20_000).optional(),
    severity: z.enum(SEVERITIES).optional(), status: z.enum(STATUSES).optional(), assignee: z.string().max(200).nullish(),
  }), req.body);
  const [d] = await db().query(
    `UPDATE defects SET title = COALESCE($2, title), description = COALESCE($3, description), severity = COALESCE($4, severity),
            status = COALESCE($5, status), assignee = CASE WHEN $6::boolean THEN $7 ELSE assignee END, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [uuidParam(req), body.title ?? null, body.description ?? null, body.severity ?? null, body.status ?? null, body.assignee !== undefined, body.assignee ?? null],
  );
  if (!d) throw notFound('Defect');
  res.json(d);
});

defectsRouter.delete('/:id', canWrite, async (req, res) => {
  await db().query('DELETE FROM defects WHERE id = $1', [uuidParam(req)]);
  res.status(204).end();
});
