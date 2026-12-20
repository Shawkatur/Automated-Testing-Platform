#!/usr/bin/env node
// @ts-check
/**
 * QualityHub CLI - trigger test runs from CI (GitHub Actions, GitLab CI, Jenkins, ...) and gate the build on the result.
 * Zero dependencies; requires Node >= 18.
 *
 *   qa run --suite "Demo API - Todos Service" [--suite <id>] [--category backend] [--env "Local Demo"]
 *          [--server http://localhost:4000] [--token qht_...] [--no-wait] [--timeout 900] [--junit results.xml]
 *   qa status <runId>
 *   qa suites
 *
 * Environment: QA_SERVER_URL, QA_API_TOKEN, plus GITHUB_SHA/GITHUB_REF_NAME, CI_COMMIT_SHA/CI_COMMIT_REF_NAME,
 * GIT_COMMIT/GIT_BRANCH are attached as run metadata automatically.
 *
 * Exit codes: 0 all runs passed · 1 a run failed/errored/was cancelled · 2 usage or connection error · 3 timeout
 */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const FINAL = new Set(['passed', 'failed', 'cancelled', 'error']);
const color = process.stdout.isTTY && !process.env.NO_COLOR
  ? { red: (/** @type {string} */ s) => `\x1b[31m${s}\x1b[0m`, green: (/** @type {string} */ s) => `\x1b[32m${s}\x1b[0m`, yellow: (/** @type {string} */ s) => `\x1b[33m${s}\x1b[0m`, dim: (/** @type {string} */ s) => `\x1b[2m${s}\x1b[0m` }
  : { red: (/** @type {string} */ s) => s, green: (/** @type {string} */ s) => s, yellow: (/** @type {string} */ s) => s, dim: (/** @type {string} */ s) => s };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    suite: { type: 'string', multiple: true, short: 's' },
    category: { type: 'string', short: 'c', multiple: true },
    env: { type: 'string', short: 'e' },
    server: { type: 'string', default: process.env.QA_SERVER_URL ?? 'http://localhost:4000' },
    token: { type: 'string', default: process.env.QA_API_TOKEN },
    'no-wait': { type: 'boolean', default: false },
    timeout: { type: 'string', default: '900' },
    junit: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const server = String(values.server).replace(/\/$/, '');

/**
 * Call the platform API. Network errors are retried (with backoff) so a brief blip does not fail the pipeline.
 * @param {string} path @param {RequestInit} [init] @param {number} [retries]
 */
async function api(path, init = {}, retries = 4) {
  if (!values.token) fail('Missing API token: pass --token or set QA_API_TOKEN (create one in Settings → API tokens)', 2);
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(server + path, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${values.token}`, ...init.headers } });
      break;
    } catch (err) {
      const e = /** @type {Error & { cause?: { code?: string, message?: string } }} */ (err);
      const reason = e.cause?.code ?? e.cause?.message ?? e.message;
      if (attempt >= retries) fail(`Cannot reach ${server}: ${reason}`, 2);
      console.error(color.dim(`  (network error: ${reason} - retrying)`));
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error ?? text; } catch { /* plain text */ }
    fail(`${init.method ?? 'GET'} ${path} → ${res.status}: ${msg}`, 2);
  }
  return res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}

/** @param {string} msg @param {number} code @returns {never} */
function fail(msg, code) {
  console.error(color.red(`✗ ${msg}`));
  process.exit(code);
}

function ciMeta() {
  const e = process.env;
  return Object.fromEntries(Object.entries({
    commit: e.GITHUB_SHA ?? e.CI_COMMIT_SHA ?? e.GIT_COMMIT,
    branch: e.GITHUB_REF_NAME ?? e.CI_COMMIT_REF_NAME ?? e.GIT_BRANCH,
    pipeline: e.GITHUB_RUN_ID ?? e.CI_PIPELINE_ID ?? e.BUILD_NUMBER,
    provider: e.GITHUB_ACTIONS ? 'github' : e.GITLAB_CI ? 'gitlab' : e.JENKINS_URL ? 'jenkins' : e.CI ? 'ci' : 'local',
  }).filter(([, v]) => v));
}

/** @param {any} run */
function summary(run) {
  const icon = run.status === 'passed' ? color.green('✓') : color.red('✗');
  const parts = [`${run.passed} passed`, run.failed ? color.red(`${run.failed} failed`) : '0 failed'];
  if (run.flaky) parts.push(color.yellow(`${run.flaky} flaky`));
  if (run.skipped) parts.push(`${run.skipped} skipped`);
  if (run.pending) parts.push(`${run.pending} manual pending`);
  return `${icon} ${run.suite_name}: ${String(run.status).toUpperCase()} - ${parts.join(', ')} ${color.dim(`(${((run.duration_ms ?? 0) / 1000).toFixed(1)}s)`)}`;
}

async function cmdRun() {
  if (!values.suite?.length && !values.category) fail('Specify at least one --suite or a --category', 2);
  const { runs } = await api('/api/ci/trigger', {
    method: 'POST',
    body: JSON.stringify({ suites: values.suite, categories: values.category, environment: values.env, meta: ciMeta() }),
  });
  for (const r of runs) console.log(`→ queued ${r.suite} ${color.dim(`${server}/runs/${r.id}`)}`);
  if (values['no-wait']) return;

  const deadline = Date.now() + Number(values.timeout) * 1000;
  /** @type {Map<string, any>} */
  const done = new Map();
  while (done.size < runs.length) {
    if (Date.now() > deadline) fail(`Timed out after ${values.timeout}s waiting for runs`, 3);
    await new Promise((r) => setTimeout(r, 2000));
    for (const r of runs) {
      if (done.has(r.id)) continue;
      const run = await api(`/api/ci/runs/${r.id}`);
      if (FINAL.has(run.status)) {
        done.set(r.id, run);
        console.log(summary(run));
        for (const f of run.failures ?? []) console.log(color.red(`    ✗ ${f.case_name}${f.variant ? ` [${f.variant}]` : ''}: ${f.error ?? ''}`));
      }
    }
  }

  if (values.junit) {
    const xmls = await Promise.all(runs.map((/** @type {{id: string}} */ r) => api(`/api/runs/${r.id}/report.junit.xml`)));
    // Merge the <testsuite> elements of each run into one document.
    const suites = xmls.map((x) => String(x).match(/<testsuite [\s\S]*?<\/testsuite>/)?.[0] ?? '').join('\n');
    await writeFile(values.junit, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="QualityHub">\n${suites}\n</testsuites>\n`);
    console.log(color.dim(`JUnit report written to ${values.junit}`));
  }
  const failed = [...done.values()].filter((r) => r.status !== 'passed');
  process.exit(failed.length ? 1 : 0);
}

async function cmdStatus(id) {
  if (!id) fail('Usage: qa status <runId>', 2);
  const run = await api(`/api/ci/runs/${id}`);
  console.log(FINAL.has(run.status) ? summary(run) : `… ${run.suite_name}: ${run.status}`);
  process.exit(run.status === 'passed' ? 0 : FINAL.has(run.status) ? 1 : 0);
}

async function cmdSuites() {
  const suites = await api('/api/suites');
  for (const s of suites) console.log(`${s.id}  ${s.category.padEnd(11)} ${s.name} ${color.dim(`(${s.case_count} cases)`)}`);
}

const [cmd, ...rest] = positionals;
if (values.help || !cmd) {
  console.log(`Usage:
  qa run --suite <name|id> [--suite ...] [--category frontend|backend|integration|e2e] [--env <name|id>]
         [--server URL] [--token TOKEN] [--no-wait] [--timeout SECONDS] [--junit FILE]
  qa status <runId>
  qa suites

Env: QA_SERVER_URL, QA_API_TOKEN`);
  process.exit(cmd ? 0 : 2);
}
if (cmd === 'run') await cmdRun();
else if (cmd === 'status') await cmdStatus(rest[0]);
else if (cmd === 'suites') await cmdSuites();
else fail(`Unknown command "${cmd}"`, 2);
