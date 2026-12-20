import { db } from '../db/index.js';
import { notFound } from '../http.js';
import { redisEnabled } from '../redis.js';
import { artifactStore, keyFromUrl } from '../storage/index.js';
import { renderPdfViaWorker } from './pdf-remote.js';

export interface RunReport {
  run: Record<string, unknown> & { id: string; suite_name: string; status: string };
  results: (Record<string, unknown> & { case_name: string; status: string; variant: string; duration_ms: number | null; error: string | null;
    stack: string | null; artifacts: { kind: string; name: string; path: string }[]; assertions: { description: string; passed: boolean; message?: string }[];
    request: unknown; response: unknown; case_type: string })[];
  generatedAt: string;
}

export async function loadRunReport(runId: string): Promise<RunReport> {
  const [run] = await db().query<RunReport['run']>('SELECT * FROM runs WHERE id = $1', [runId]);
  if (!run) throw notFound('Run');
  const results = await db().query<RunReport['results'][number]>('SELECT * FROM run_results WHERE run_id = $1 ORDER BY position', [runId]);
  return { run, results, generatedAt: new Date().toISOString() };
}

const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

async function embedScreenshot(path: string): Promise<string | null> {
  const key = keyFromUrl(path);
  if (!key) return null;
  const data = await artifactStore().getBuffer(key).catch(() => null);
  return data ? `data:image/png;base64,${data.toString('base64')}` : null;
}

const STATUS_COLOR: Record<string, string> = {
  passed: '#0aac23', flaky: '#b07a00', failed: '#dc3c3d', error: '#dc3c3d', skipped: '#666666', pending: '#257de0', cancelled: '#666666', running: '#257de0', queued: '#666666',
};

/** Self-contained HTML report (failure screenshots are embedded so the file can be shared on its own). */
export async function renderHtmlReport(report: RunReport): Promise<string> {
  const { run, results } = report;
  const failures = results.filter((r) => r.status === 'failed' || r.status === 'error');
  const badge = (s: string) => `<span class="badge" style="border-color:${STATUS_COLOR[s] ?? '#666'};color:${STATUS_COLOR[s] ?? '#666'}">${esc(s)}</span>`;
  const passRate = Number(run.total) ? Math.round(((Number(run.passed) + Number(run.flaky)) / (Number(run.total) - Number(run.skipped) - Number(run.pending) || 1)) * 100) : 0;

  const failureBlocks = await Promise.all(failures.map(async (r) => {
    const shots = await Promise.all(r.artifacts.filter((a) => a.kind === 'screenshot').map((a) => embedScreenshot(a.path)));
    return `<section class="failure">
      <h3>${esc(r.case_name)} ${r.variant ? `<small>${esc(r.variant)}</small>` : ''}</h3>
      <p class="err">${esc(r.error)}</p>
      ${r.assertions.length ? `<ul>${r.assertions.map((a) => `<li>${a.passed ? '✓' : '✗'} ${esc(a.description)}${a.message ? ` - <em>${esc(a.message)}</em>` : ''}</li>`).join('')}</ul>` : ''}
      ${r.request ? `<details><summary>Request</summary><pre>${esc(JSON.stringify(r.request, null, 2))}</pre></details>` : ''}
      ${r.response ? `<details><summary>Response</summary><pre>${esc(JSON.stringify(r.response, null, 2))}</pre></details>` : ''}
      ${r.stack ? `<details><summary>Stack trace</summary><pre>${esc(r.stack)}</pre></details>` : ''}
      ${shots.filter(Boolean).map((src) => `<img src="${src}" alt="Failure screenshot">`).join('')}
    </section>`;
  }));

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test report - ${esc(run.suite_name)}</title>
<style>
  body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#191919;margin:0;padding:32px;background:#f9f9f9}
  main{max-width:1100px;margin:auto;background:#fff;border:1px solid #e7e7e7;border-radius:10px;padding:32px}
  h1{margin:0 0 4px;font-size:22px} .muted{color:#666}
  .kpis{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin:24px 0}
  .kpi{border:1px solid #e7e7e7;border-radius:8px;padding:12px} .kpi b{display:block;font-size:22px}
  table{width:100%;border-collapse:collapse;margin-top:8px} th,td{text-align:left;padding:8px;border-bottom:1px solid #eee;vertical-align:top}
  th{font-size:12px;text-transform:uppercase;color:#666;letter-spacing:.04em}
  .badge{display:inline-block;border:1px solid;border-radius:999px;padding:0 8px;font-size:12px;font-weight:600}
  .failure{border:1px solid #f3c7c7;border-radius:8px;padding:16px;margin:16px 0;page-break-inside:avoid}
  .failure h3{margin:0 0 8px} .err{color:#b42324;font-family:ui-monospace,monospace;white-space:pre-wrap}
  pre{background:#f5f5f5;padding:12px;border-radius:6px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all}
  img{max-width:100%;border:1px solid #ddd;border-radius:6px;margin-top:8px}
  td.err-cell{color:#b42324;font-size:12px;max-width:420px}
</style></head><body><main>
<h1>${esc(run.suite_name)} ${badge(run.status)}</h1>
<div class="muted">Run ${esc(run.id)} · ${esc(run.category)} · environment ${esc(run.environment_name)} · trigger ${esc(run.trigger)} ·
  started ${esc(run.started_at ? new Date(run.started_at as string).toLocaleString() : '-')} · generated ${esc(new Date(report.generatedAt).toLocaleString())}</div>
<div class="kpis">
  <div class="kpi"><span class="muted">Pass rate</span><b>${passRate}%</b></div>
  <div class="kpi"><span class="muted">Total</span><b>${esc(run.total)}</b></div>
  <div class="kpi"><span class="muted">Passed</span><b>${esc(run.passed)}</b></div>
  <div class="kpi"><span class="muted">Failed</span><b>${esc(run.failed)}</b></div>
  <div class="kpi"><span class="muted">Flaky</span><b>${esc(run.flaky)}</b></div>
  <div class="kpi"><span class="muted">Duration</span><b>${run.duration_ms != null ? `${(Number(run.duration_ms) / 1000).toFixed(1)}s` : '-'}</b></div>
</div>
<h2>Results</h2>
<table><thead><tr><th>Test</th><th>Type</th><th>Variant</th><th>Status</th><th>Duration</th><th>Error</th></tr></thead><tbody>
${results.map((r) => `<tr><td>${esc(r.case_name)}</td><td>${esc(r.case_type)}</td><td>${esc(r.variant)}</td><td>${badge(r.status)}</td>
  <td>${r.duration_ms != null ? `${r.duration_ms}ms` : '-'}</td><td class="err-cell">${esc(r.error ?? '')}</td></tr>`).join('\n')}
</tbody></table>
${failures.length ? `<h2>Failures (${failures.length})</h2>${failureBlocks.join('\n')}` : '<p>No failures 🎉</p>'}
</main></body></html>`;
}

/** Render a PDF from HTML with a local Chromium (in-process mode, and inside the Playwright worker). */
export async function htmlToPdf(html: string): Promise<Buffer> {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    return await page.pdf({ format: 'A4', printBackground: true, margin: { top: '12mm', bottom: '12mm', left: '10mm', right: '10mm' } });
  } finally {
    await browser.close();
  }
}

/** With Redis configured the API has no browser, so a Playwright worker renders the PDF. */
export async function renderPdfReport(report: RunReport): Promise<Buffer> {
  const html = await renderHtmlReport(report);
  return redisEnabled() ? renderPdfViaWorker(html) : htmlToPdf(html);
}

/** JUnit XML - understood natively by GitHub Actions, GitLab CI and Jenkins test reporters. */
export function renderJunit(report: RunReport): string {
  const x = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
  const { run, results } = report;
  const cases = results.map((r) => {
    const name = r.variant ? `${r.case_name} [${r.variant}]` : r.case_name;
    const time = ((r.duration_ms ?? 0) / 1000).toFixed(3);
    let body = '';
    if (r.status === 'failed' || r.status === 'error') body = `<failure message="${x(r.error)}">${x(r.stack ?? r.error)}</failure>`;
    else if (r.status === 'skipped' || r.status === 'pending') body = `<skipped message="${x(r.status === 'pending' ? 'manual test awaiting result' : r.error ?? 'skipped')}"/>`;
    return `    <testcase classname="${x(run.suite_name)}.${x(r.case_type)}" name="${x(name)}" time="${time}">${body}</testcase>`;
  });
  const failures = results.filter((r) => r.status === 'failed' || r.status === 'error').length;
  const skipped = results.filter((r) => r.status === 'skipped' || r.status === 'pending').length;
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="QualityHub" tests="${results.length}" failures="${failures}" time="${((Number(run.duration_ms) || 0) / 1000).toFixed(3)}">
  <testsuite name="${x(run.suite_name)}" tests="${results.length}" failures="${failures}" skipped="${skipped}" timestamp="${x(run.started_at ? new Date(run.started_at as string).toISOString() : '')}">
${cases.join('\n')}
  </testsuite>
</testsuites>
`;
}
