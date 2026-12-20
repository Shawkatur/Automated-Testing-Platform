import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, withToken, type LogEntry, type RunDetail, type RunResult } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, formatDate, formatDuration, Icon, Modal, ResultBar, Spinner, StatusBadge, TYPE_LABEL, useLoad, useToast } from '../components/ui';
import { useRealtime } from '../realtime';

type Filter = 'all' | 'failed' | 'flaky' | 'manual';

export function RunDetailPage() {
  const { id = '' } = useParams();
  const [run, setRun] = useState<RunDetail>();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [error, setError] = useState<unknown>();
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [defectFor, setDefectFor] = useState<RunResult | null>(null);
  const { canWrite } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();

  useEffect(() => {
    let alive = true;
    setRun(undefined);
    setLogs([]);
    Promise.all([api.run(id), api.runLogs(id)]).then(([r, l]) => {
      if (!alive) return;
      setRun(r);
      setLogs((streamed) => [...l, ...streamed.filter((s) => !l.some((x) => x.ts === s.ts && x.message === s.message))]);
    }).catch(setError);
    return () => { alive = false; };
  }, [id]);

  useRealtime((e) => {
    if (e.type === 'run.updated' && e.run.id === id) setRun((r) => (r ? { ...r, ...e.run, results: r.results } : r));
    if (e.type === 'result.updated' && e.runId === id) {
      setRun((r) => {
        if (!r) return r;
        const exists = r.results.some((x) => x.id === e.result.id);
        const results = exists ? r.results.map((x) => (x.id === e.result.id ? e.result : x)) : [...r.results, e.result].sort((a, b) => a.position - b.position);
        return { ...r, results };
      });
    }
    if (e.type === 'log' && e.runId === id) setLogs((l) => [...l, e.entry]);
  });

  const visible = useMemo(() => (run?.results ?? []).filter((r) => {
    if (filter === 'failed') return r.status === 'failed' || r.status === 'error';
    if (filter === 'flaky') return r.status === 'flaky';
    if (filter === 'manual') return r.case_type === 'manual';
    return true;
  }), [run, filter]);

  if (error) return <ErrorBox error={error} />;
  if (!run) return <Spinner />;
  const active = run.status === 'queued' || run.status === 'running';
  const done = run.results.filter((r) => !['queued', 'running'].includes(r.status)).length;

  const cancel = async () => { try { await api.cancelRun(run.id); toast('Cancelling run…'); } catch (e) { toast((e as Error).message, 'error'); } };
  const rerun = async () => { const r = await api.rerun(run.id); navigate(`/runs/${r.id}`); };
  const meta = Object.entries(run.meta ?? {});

  return (
    <>
      <div className="small"><Link to="/runs">← Runs</Link></div>
      <div className="page-head" style={{ marginTop: 8 }}>
        <div>
          <div className="row"><h1>{run.suite_name}</h1><StatusBadge status={run.status} /></div>
          <div className="sub">
            <Link to={`/suites/${run.suite_id}`}>Suite</Link> · {run.environment_name} · {run.trigger}{run.triggered_by_name ? ` by ${run.triggered_by_name}` : ''} · started {formatDate(run.started_at ?? run.created_at)}
            {meta.length > 0 && <> · {meta.map(([k, v]) => <span key={k} className="tag" style={{ marginLeft: 4 }}>{k}: {String(v).slice(0, 12)}</span>)}</>}
          </div>
        </div>
        <span className="spacer" />
        <div className="row wrap">
          <ExportMenu runId={run.id} />
          {canWrite && active && <button className="btn danger" onClick={cancel}><Icon name="stop" />Cancel</button>}
          {canWrite && !active && <button className="btn primary" onClick={rerun}><Icon name="refresh" />Re-run</button>}
        </div>
      </div>
      {run.error && <div className="error-box" style={{ marginBottom: 16 }}>{run.error}</div>}

      <div className="grid kpis" style={{ marginBottom: 16 }}>
        {[['Progress', `${done} / ${run.total}`], ['Passed', run.passed], ['Failed', run.failed], ['Flaky', run.flaky], ['Skipped', run.skipped], ['Manual pending', run.pending],
          ['Duration', active ? '…' : formatDuration(run.duration_ms)]].map(([l, v]) => (
          <div key={l} className="card kpi"><div className="label">{l}</div><div className="value" style={{ fontSize: 22 }}>{v}</div></div>
        ))}
      </div>
      <div style={{ marginBottom: 16 }}><ResultBar passed={run.passed} failed={run.failed} flaky={run.flaky} total={run.total} /></div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-head">
          <h2>Results</h2><span className="spacer" />
          <div className="seg" role="group" aria-label="Filter results">
            {(['all', 'failed', 'flaky', 'manual'] as const).map((f) => <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{f[0]!.toUpperCase() + f.slice(1)}</button>)}
          </div>
        </div>
        <div className="card-body flush table-wrap">
          <table className="tbl">
            <thead><tr><th>Status</th><th>Test</th><th>Type</th><th>Variant</th><th className="num">Attempts</th><th className="num">Duration</th></tr></thead>
            <tbody>
              {visible.map((r) => (
                <Fragment key={r.id}>
                  <tr className="clickable" onClick={() => setOpen(open === r.id ? null : r.id)} aria-expanded={open === r.id}>
                    <td><StatusBadge status={r.status} /></td>
                    <td><div style={{ fontWeight: 500 }}>{r.case_name}</div>
                      {r.error && <div className="small" style={{ color: 'var(--bad-ink)', maxWidth: 640 }}>{r.error.slice(0, 220)}</div>}</td>
                    <td><span className="tag">{TYPE_LABEL[r.case_type]}</span></td>
                    <td className="small muted">{r.variant || '-'}</td>
                    <td className="num">{r.attempts || '-'}</td>
                    <td className="num">{formatDuration(r.duration_ms)}</td>
                  </tr>
                  {open === r.id && (
                    <tr><td colSpan={6} style={{ background: 'var(--surface-2)' }}>
                      <ResultDetail result={r} suiteId={run.suite_id} canWrite={canWrite} onLogDefect={() => setDefectFor(r)}
                        onRecorded={(updated) => setRun((x) => (x ? { ...x, results: x.results.map((y) => (y.id === updated.id ? updated : y)) } : x))} />
                    </td></tr>
                  )}
                </Fragment>
              ))}
              {!visible.length && <tr><td colSpan={6} className="empty">Nothing to show</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="card-head"><h2>Execution log</h2>{active && <span className="row small muted" style={{ gap: 6 }}><Spinner /> streaming</span>}</div>
        <div className="card-body"><LogConsole logs={logs} /></div>
      </div>
      {defectFor && <DefectDialog result={defectFor} suiteName={run.suite_name} onClose={() => setDefectFor(null)} onCreated={() => { setDefectFor(null); toast('Defect logged'); }} />}
    </>
  );
}

function ExportMenu({ runId }: { runId: string }) {
  const base = `/api/runs/${runId}`;
  return (
    <div className="seg" role="group" aria-label="Export report">
      <a className="btn ghost sm" style={{ borderRadius: 0 }} href={withToken(`${base}/report.html`)} target="_blank" rel="noreferrer"><Icon name="external" />HTML</a>
      <a className="btn ghost sm" style={{ borderRadius: 0 }} href={withToken(`${base}/report.pdf`)}><Icon name="download" />PDF</a>
      <a className="btn ghost sm" style={{ borderRadius: 0 }} href={withToken(`${base}/report.json`)}><Icon name="download" />JSON</a>
      <a className="btn ghost sm" style={{ borderRadius: 0 }} href={withToken(`${base}/report.junit.xml`)} download={`run-${runId}.junit.xml`}><Icon name="download" />JUnit</a>
    </div>
  );
}

function LogConsole({ logs }: { logs: LogEntry[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => { if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [logs]);
  return (
    <div className="console" ref={ref} role="log" aria-live="off"
      onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
      {logs.length ? logs.map((l, i) => (
        <div key={i} className={l.level}><span className="ts">{new Date(l.ts).toLocaleTimeString()}</span>{l.message}</div>
      )) : <span className="ts">Waiting for output…</span>}
    </div>
  );
}

function ResultDetail({ result: r, suiteId, canWrite, onLogDefect, onRecorded }: {
  result: RunResult; suiteId: string; canWrite: boolean; onLogDefect: () => void; onRecorded: (r: RunResult) => void;
}) {
  const [tab, setTab] = useState<'overview' | 'request' | 'response' | 'logs' | 'stack'>('overview');
  const tabs = (['overview', 'request', 'response', 'logs', 'stack'] as const).filter((t) =>
    t === 'overview' || (t === 'request' && r.request) || (t === 'response' && r.response) || (t === 'logs' && r.logs?.length) || (t === 'stack' && r.stack));

  return (
    <div className="stack" style={{ padding: '4px 0', gap: 12 }}>
      <div className="tabs">{tabs.map((t) => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>)}</div>
      {tab === 'overview' && (
        <div className="stack" style={{ gap: 12 }}>
          {r.error && <div className="error-box mono">{r.error}</div>}
          {r.notes && <div className="small"><strong>Notes:</strong> {r.notes}</div>}
          {r.assertions?.length > 0 && (
            <ul className="assert-list">
              {r.assertions.map((a, i) => (
                <li key={i}>
                  <span className={`badge ${a.passed ? 'good' : 'bad'}`}><Icon name={a.passed ? 'check' : 'x'} />{a.passed ? 'Pass' : 'Fail'}</span>
                  <span className="mono">{a.description}</span>
                  {!a.passed && a.message && <span className="small" style={{ color: 'var(--bad-ink)' }}>- {a.message}</span>}
                </li>
              ))}
            </ul>
          )}
          {r.artifacts?.length > 0 && (
            <div className="artifacts">
              {r.artifacts.map((a) => a.kind === 'screenshot'
                ? <figure key={a.path} style={{ margin: 0 }}><a href={withToken(a.path)} target="_blank" rel="noreferrer"><img src={withToken(a.path)} alt={`Screenshot: ${a.name}`} loading="lazy" /></a><figcaption className="small muted">{a.name}</figcaption></figure>
                : <figure key={a.path} style={{ margin: 0 }}><video src={withToken(a.path)} controls preload="metadata" /><figcaption className="small muted">Video recording</figcaption></figure>)}
            </div>
          )}
          {r.case_type === 'manual' && <ManualPanel result={r} suiteId={suiteId} canWrite={canWrite} onRecorded={onRecorded} />}
          {canWrite && (r.status === 'failed' || r.status === 'error' || r.status === 'flaky') && (
            <div><button className="btn sm" onClick={onLogDefect}><Icon name="bug" />Log defect</button></div>
          )}
        </div>
      )}
      {tab === 'request' && <pre>{JSON.stringify(r.request, null, 2)}</pre>}
      {tab === 'response' && <pre>{JSON.stringify(r.response, null, 2)}</pre>}
      {tab === 'logs' && <pre>{r.logs.join('\n')}</pre>}
      {tab === 'stack' && <pre>{r.stack}</pre>}
    </div>
  );
}

function ManualPanel({ result, suiteId, canWrite, onRecorded }: { result: RunResult; suiteId: string; canWrite: boolean; onRecorded: (r: RunResult) => void }) {
  const { data: suite } = useLoad(() => api.suite(suiteId), [suiteId]);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<unknown>();
  const def = suite?.cases?.find((c) => c.id === result.case_id)?.definition as { preconditions?: string; steps?: string[]; expected?: string } | undefined;
  const record = async (status: 'passed' | 'failed' | 'skipped') => {
    try { onRecorded(await api.recordResult(result.run_id, result.id, status, notes)); } catch (e) { setError(e); }
  };
  return (
    <div className="card card-body stack" style={{ gap: 10 }}>
      {def ? <>
        {def.preconditions && <div><strong>Preconditions:</strong> {def.preconditions}</div>}
        <ol style={{ margin: 0, paddingLeft: 20 }}>{def.steps?.map((s, i) => <li key={i}>{s}</li>)}</ol>
        {def.expected && <div><strong>Expected:</strong> {def.expected}</div>}
      </> : <Spinner />}
      {canWrite && <>
        <label className="field">Tester notes<input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Observations, environment details…" /></label>
        <div className="row">
          <button className="btn" onClick={() => record('passed')}><Icon name="check" />Mark passed</button>
          <button className="btn danger" onClick={() => record('failed')}><Icon name="x" />Mark failed</button>
          <button className="btn" onClick={() => record('skipped')}><Icon name="skip" />Skip</button>
        </div>
      </>}
      <ErrorBox error={error} />
    </div>
  );
}

function DefectDialog({ result, suiteName, onClose, onCreated }: { result: RunResult; suiteName: string; onClose: () => void; onCreated: () => void }) {
  const [title, setTitle] = useState(`[${suiteName}] ${result.case_name}${result.variant ? ` (${result.variant})` : ''} failed`);
  const [description, setDescription] = useState(result.error ?? '');
  const [severity, setSeverity] = useState('major');
  const [assignee, setAssignee] = useState('');
  const [error, setError] = useState<unknown>();
  const create = async () => {
    try { await api.createDefect({ title, description, severity, assignee: assignee || null, resultId: result.id }); onCreated(); } catch (e) { setError(e); }
  };
  return (
    <Modal title="Log defect" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={create}>Log defect</button></>}>
      <label className="field">Title<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <div className="form-grid">
        <label className="field">Severity<select value={severity} onChange={(e) => setSeverity(e.target.value)}>
          {['critical', 'major', 'minor', 'trivial'].map((s) => <option key={s}>{s}</option>)}</select></label>
        <label className="field">Assignee<input value={assignee} onChange={(e) => setAssignee(e.target.value)} placeholder="optional" /></label>
      </div>
      <label className="field">Description<textarea rows={5} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <div className="small muted">Stack trace, request/response payloads and the failure screenshot are attached automatically.</div>
      <ErrorBox error={error} />
    </Modal>
  );
}
