import { Router } from 'express';
import { z } from 'zod';
import { canWrite } from '../auth/index.js';
import { db } from '../db/index.js';
import { refreshRun } from '../engine/executor.js';
import { createRun, runQueue } from '../engine/queue.js';
import { HttpError, isUuid, notFound, parse, uuidParam } from '../http.js';
import { broadcast } from '../realtime.js';
import { loadRunReport, renderHtmlReport, renderJunit, renderPdfReport } from '../reports/index.js';

export const runsRouter = Router();

runsRouter.get('/', async (req, res) => {
  const q = parse(z.object({
    suiteId: z.string().uuid().optional(),
    status: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  }), req.query);
  const rows = await db().query(
    `SELECT r.*, u.name AS triggered_by_name FROM runs r LEFT JOIN users u ON u.id = r.triggered_by
      WHERE ($1::uuid IS NULL OR r.suite_id = $1) AND ($2::text IS NULL OR r.status = $2)
      ORDER BY r.created_at DESC LIMIT $3 OFFSET $4`,
    [q.suiteId ?? null, q.status ?? null, q.limit, q.offset],
  );
  res.json(rows);
});

runsRouter.get('/queue', async (_req, res) => { res.json(await runQueue.stats()); });

runsRouter.get('/:id', async (req, res) => {
  const report = await loadRunReport(uuidParam(req));
  res.json({ ...report.run, results: report.results });
});

runsRouter.get('/:id/logs', async (req, res) => {
  const after = Number(req.query.after) || 0;
  res.json(await db().query('SELECT id, ts, level, message FROM run_logs WHERE run_id = $1 AND id > $2 ORDER BY id LIMIT 5000', [uuidParam(req), after]));
});

runsRouter.post('/:id/cancel', canWrite, async (req, res) => {
  const id = uuidParam(req);
  if (!(await runQueue.cancel(id))) throw new HttpError(409, 'Run is not queued or running');
  res.status(202).json({ ok: true });
});

runsRouter.post('/:id/rerun', canWrite, async (req, res) => {
  const [prev] = await db().query<{ suite_id: string; environment_id: string | null }>('SELECT suite_id, environment_id FROM runs WHERE id = $1', [uuidParam(req)]);
  if (!prev) throw notFound('Run');
  res.status(202).json(await createRun({ suiteId: prev.suite_id, environmentId: prev.environment_id, trigger: 'manual', userId: req.user!.id }));
});

runsRouter.delete('/:id', canWrite, async (req, res) => {
  const id = uuidParam(req);
  const [run] = await db().query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [id]);
  if (run && ['queued', 'running'].includes(run.status)) throw new HttpError(409, 'Cancel the run before deleting it');
  await db().query('DELETE FROM runs WHERE id = $1', [id]);
  res.status(204).end();
});

/** Record the outcome of a manual test (or override an automated result after triage). */
runsRouter.patch('/:id/results/:resultId', canWrite, async (req, res) => {
  const runId = uuidParam(req);
  const resultId = req.params.resultId;
  if (!isUuid(resultId)) throw notFound('Result');
  const body = parse(z.object({ status: z.enum(['passed', 'failed', 'skipped']), notes: z.string().max(5000).default('') }), req.body);
  const [result] = await db().query(
    `UPDATE run_results SET status = $3, notes = $4, error = CASE WHEN $3 = 'failed' THEN NULLIF($4, '') ELSE error END, finished_at = now()
      WHERE id = $2 AND run_id = $1 RETURNING *`,
    [runId, resultId, body.status, `${body.notes}${body.notes ? ' ' : ''}(recorded by ${req.user!.name})`.trim()],
  );
  if (!result) throw notFound('Result');
  broadcast({ type: 'result.updated', runId, result });
  const run = await refreshRun(runId);
  if (run && !['queued', 'running', 'cancelled'].includes(String(run.status))) {
    await refreshRun(runId, { status: Number(run.failed) > 0 ? 'failed' : run.status === 'error' ? 'error' : 'passed' });
  }
  res.json(result);
});

// ---- Reports ----------------------------------------------------------------------
runsRouter.get('/:id/report.json', async (req, res) => {
  const report = await loadRunReport(uuidParam(req));
  res.setHeader('Content-Disposition', `attachment; filename="run-${report.run.id}.json"`);
  res.json(report);
});

runsRouter.get('/:id/report.html', async (req, res) => {
  const report = await loadRunReport(uuidParam(req));
  if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="run-${report.run.id}.html"`);
  res.type('html').send(await renderHtmlReport(report));
});

runsRouter.get('/:id/report.pdf', async (req, res) => {
  const report = await loadRunReport(uuidParam(req));
  let pdf: Buffer;
  try {
    pdf = await renderPdfReport(report);
  } catch (err) {
    throw new HttpError(501, `PDF export failed (needs Playwright Chromium locally, or a running Playwright worker in Docker): ${(err as Error).message.split('\n')[0]}`);
  }
  res.setHeader('Content-Disposition', `attachment; filename="run-${report.run.id}.pdf"`);
  res.type('application/pdf').send(pdf);
});

runsRouter.get('/:id/report.junit.xml', async (req, res) => {
  const report = await loadRunReport(uuidParam(req));
  res.type('application/xml').send(renderJunit(report));
});
