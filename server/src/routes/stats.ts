import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { parse } from '../http.js';

export const statsRouter = Router();

/** Everything the quality dashboard needs in one round-trip. */
statsRouter.get('/overview', async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
  const since = new Date(Date.now() - days * 86_400_000);

  const [totals] = await db().query<Record<string, number>>(
    `SELECT count(*)::int AS runs,
            count(*) FILTER (WHERE status = 'passed')::int AS runs_passed,
            count(*) FILTER (WHERE status IN ('failed', 'error'))::int AS runs_failed,
            COALESCE(sum(passed), 0)::int AS tests_passed, COALESCE(sum(failed), 0)::int AS tests_failed,
            COALESCE(sum(flaky), 0)::int AS tests_flaky,
            COALESCE(avg(duration_ms) FILTER (WHERE finished_at IS NOT NULL), 0)::int AS avg_duration_ms
       FROM runs WHERE created_at >= $1`, [since],
  );
  const [defects] = await db().query<Record<string, number>>(
    `SELECT count(*) FILTER (WHERE status IN ('open', 'in_progress'))::int AS open,
            count(*) FILTER (WHERE status IN ('open', 'in_progress') AND severity = 'critical')::int AS critical
       FROM defects`,
  );
  const [counts] = await db().query<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM suites) AS suites, (SELECT count(*)::int FROM test_cases) AS cases`,
  );

  const trendRows = await db().query<{ day: string; runs: number; passed: number; failed: number; flaky: number; avg_duration_ms: number }>(
    `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*)::int AS runs,
            COALESCE(sum(passed), 0)::int AS passed, COALESCE(sum(failed), 0)::int AS failed, COALESCE(sum(flaky), 0)::int AS flaky,
            COALESCE(avg(duration_ms) FILTER (WHERE finished_at IS NOT NULL), 0)::int AS avg_duration_ms
       FROM runs WHERE created_at >= $1 GROUP BY 1 ORDER BY 1`, [since],
  );
  // Fill missing days so the time axis is continuous.
  const byDay = new Map(trendRows.map((r) => [r.day, r]));
  const trend = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    const r = byDay.get(day);
    const executed = r ? r.passed + r.failed + r.flaky : 0;
    trend.push({
      day, runs: r?.runs ?? 0, passed: r?.passed ?? 0, failed: r?.failed ?? 0, flaky: r?.flaky ?? 0,
      passRate: executed ? Math.round(((r!.passed + r!.flaky) / executed) * 1000) / 10 : null,
      avgDurationMs: r?.avg_duration_ms || null,
    });
  }

  const flakyTests = await db().query(
    `SELECT rr.case_id, max(rr.case_name) AS case_name, max(r.suite_name) AS suite_name, max(r.suite_id::text) AS suite_id,
            count(*)::int AS executions,
            count(*) FILTER (WHERE rr.status = 'flaky')::int AS flaky,
            count(*) FILTER (WHERE rr.status = 'passed')::int AS passed,
            count(*) FILTER (WHERE rr.status IN ('failed', 'error'))::int AS failed
       FROM run_results rr JOIN runs r ON r.id = rr.run_id
      WHERE r.created_at >= $1 AND rr.case_id IS NOT NULL AND rr.status IN ('passed', 'failed', 'flaky', 'error')
      GROUP BY rr.case_id
     HAVING count(*) FILTER (WHERE rr.status = 'flaky') > 0
         OR (count(*) FILTER (WHERE rr.status = 'passed') > 0 AND count(*) FILTER (WHERE rr.status IN ('failed', 'error')) > 0)
      ORDER BY (count(*) FILTER (WHERE rr.status = 'flaky') + LEAST(count(*) FILTER (WHERE rr.status = 'passed'), count(*) FILTER (WHERE rr.status IN ('failed', 'error'))))::float / count(*) DESC
      LIMIT 10`, [since],
  );
  const slowestTests = await db().query(
    `SELECT rr.case_id, max(rr.case_name) AS case_name, max(rr.case_type) AS case_type, max(r.suite_name) AS suite_name,
            avg(rr.duration_ms)::int AS avg_ms, max(rr.duration_ms)::int AS max_ms, count(*)::int AS executions
       FROM run_results rr JOIN runs r ON r.id = rr.run_id
      WHERE r.created_at >= $1 AND rr.duration_ms IS NOT NULL AND rr.case_type <> 'manual'
      GROUP BY rr.case_id ORDER BY avg(rr.duration_ms) DESC LIMIT 8`, [since],
  );
  const byCategory = await db().query(
    `SELECT category, count(*)::int AS runs, COALESCE(sum(passed), 0)::int AS passed, COALESCE(sum(failed), 0)::int AS failed,
            COALESCE(sum(flaky), 0)::int AS flaky
       FROM runs WHERE created_at >= $1 GROUP BY category ORDER BY category`, [since],
  );
  const recentRuns = await db().query(
    `SELECT id, suite_name, category, status, total, passed, failed, flaky, duration_ms, trigger, created_at
       FROM runs ORDER BY created_at DESC LIMIT 8`,
  );

  const executed = (totals?.tests_passed ?? 0) + (totals?.tests_failed ?? 0) + (totals?.tests_flaky ?? 0);
  res.json({
    days,
    totals: {
      ...totals, ...counts,
      passRate: executed ? Math.round((((totals?.tests_passed ?? 0) + (totals?.tests_flaky ?? 0)) / executed) * 1000) / 10 : null,
      openDefects: defects?.open ?? 0, criticalDefects: defects?.critical ?? 0,
    },
    trend, flakyTests, slowestTests, byCategory, recentRuns,
  });
});
