import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type CaseType, type Suite, type SuiteConfig, type TestCase } from '../api';
import { useAuth } from '../auth';
import { RunDialog } from '../components/RunDialog';
import { CASE_HELP, CASE_TEMPLATES, HOOKS_HELP } from '../components/templates';
import { CATEGORY_LABEL, Empty, ErrorBox, formatDuration, Icon, Modal, ResultBar, Spinner, StatusBadge, timeAgo, TYPE_LABEL, useLoad, useToast } from '../components/ui';
import { useRealtime } from '../realtime';

export function SuiteDetailPage() {
  const { id = '' } = useParams();
  const { data: suite, error, reload } = useLoad(() => api.suite(id), [id]);
  const runs = useLoad(() => api.runs({ suiteId: id, limit: 20 }), [id]);
  const { canWrite } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [tab, setTab] = useState<'cases' | 'runs'>('cases');
  const [editing, setEditing] = useState<TestCase | 'new' | null>(null);
  const [settings, setSettings] = useState(false);
  const [running, setRunning] = useState(false);
  useRealtime((e) => { if (e.type === 'run.updated' && e.run.suite_id === id) runs.reload(); });

  if (error) return <ErrorBox error={error} />;
  if (!suite) return <Spinner />;
  const cases = suite.cases ?? [];

  const move = async (index: number, dir: -1 | 1) => {
    const ids = cases.map((c) => c.id);
    const j = index + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    await api.reorderCases(suite.id, ids);
    reload();
  };
  const toggle = async (c: TestCase) => { await api.toggleCase(c.id, !c.enabled); reload(); };
  const remove = async (c: TestCase) => {
    if (!window.confirm(`Delete test case "${c.name}"?`)) return;
    await api.deleteCase(c.id);
    toast('Test case deleted');
    reload();
  };
  const removeSuite = async () => {
    if (!window.confirm(`Delete suite "${suite.name}" with all its cases and run history?`)) return;
    await api.deleteSuite(suite.id);
    navigate('/suites');
  };
  const matrix = `${suite.config.browsers?.join(', ')} × ${suite.config.viewports?.join(', ')}`;

  return (
    <>
      <div className="small"><Link to="/suites">← Test suites</Link></div>
      <div className="page-head" style={{ marginTop: 8 }}>
        <div>
          <div className="row"><h1>{suite.name}</h1><span className="tag">{CATEGORY_LABEL[suite.category]}</span></div>
          <div className="sub" style={{ maxWidth: 820 }}>{suite.description}</div>
          <div className="small muted" style={{ marginTop: 6 }}>
            Concurrency {suite.config.concurrency ?? 'default'} · retries {suite.config.retries} · UI matrix {matrix} · video {suite.config.recordVideo} ·
            auto-defects {suite.config.autoDefects ? 'on' : 'off'} · hooks {suite.hooks.beforeAll?.length ?? 0} before / {suite.hooks.afterAll?.length ?? 0} after
          </div>
        </div>
        <span className="spacer" />
        {canWrite && <>
          <button className="btn" onClick={() => setSettings(true)}><Icon name="settings" />Settings &amp; hooks</button>
          <button className="btn danger" onClick={removeSuite}><Icon name="trash" />Delete</button>
          <button className="btn primary" onClick={() => setRunning(true)} disabled={!cases.some((c) => c.enabled)}><Icon name="play" />Run suite</button>
        </>}
      </div>

      <div className="tabs" style={{ marginBottom: 16 }}>
        <button className={tab === 'cases' ? 'on' : ''} onClick={() => setTab('cases')}>Test cases ({cases.length})</button>
        <button className={tab === 'runs' ? 'on' : ''} onClick={() => setTab('runs')}>Run history</button>
      </div>

      {tab === 'cases' && (
        <div className="card">
          <div className="card-head"><h2>Test cases</h2><span className="spacer" />
            {canWrite && <button className="btn sm primary" onClick={() => setEditing('new')}><Icon name="plus" />Add test case</button>}
          </div>
          <div className="card-body flush table-wrap">
            {cases.length ? (
              <table className="tbl">
                <thead><tr><th style={{ width: 40 }}>#</th><th>Name</th><th>Type</th><th>Target</th><th>Enabled</th><th /></tr></thead>
                <tbody>{cases.map((c, i) => (
                  <tr key={c.id} style={{ opacity: c.enabled ? 1 : 0.55 }}>
                    <td className="muted">{i + 1}</td>
                    <td><div style={{ fontWeight: 500 }}>{c.name}</div>{c.description && <div className="small muted">{c.description}</div>}</td>
                    <td><span className="tag">{TYPE_LABEL[c.type]}</span></td>
                    <td className="small mono muted" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{caseTarget(c)}</td>
                    <td><input type="checkbox" checked={c.enabled} disabled={!canWrite} onChange={() => toggle(c)} aria-label="Enabled" /></td>
                    <td className="num" style={{ whiteSpace: 'nowrap' }}>
                      {canWrite ? <>
                        <button className="btn ghost sm" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">↑</button>
                        <button className="btn ghost sm" onClick={() => move(i, 1)} disabled={i === cases.length - 1} aria-label="Move down">↓</button>
                        <button className="btn sm" onClick={() => setEditing(c)}><Icon name="edit" />Edit</button>
                        <button className="btn ghost sm danger" onClick={() => remove(c)} aria-label="Delete"><Icon name="trash" /></button>
                      </> : <button className="btn sm" onClick={() => setEditing(c)}>View</button>}
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            ) : <Empty>No test cases yet{canWrite ? ' - add the first one.' : '.'}</Empty>}
          </div>
        </div>
      )}

      {tab === 'runs' && (
        <div className="card table-wrap">
          {runs.data?.length ? (
            <table className="tbl">
              <thead><tr><th>Status</th><th>Started</th><th>Environment</th><th>Trigger</th><th style={{ width: 140 }}>Results</th><th className="num">Duration</th></tr></thead>
              <tbody>{runs.data.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => navigate(`/runs/${r.id}`)}>
                  <td><StatusBadge status={r.status} /></td><td>{timeAgo(r.created_at)}</td><td>{r.environment_name}</td><td>{r.trigger}</td>
                  <td><ResultBar passed={r.passed} failed={r.failed} flaky={r.flaky} total={r.total} /></td><td className="num">{formatDuration(r.duration_ms)}</td>
                </tr>
              ))}</tbody>
            </table>
          ) : <Empty>No runs yet</Empty>}
        </div>
      )}

      {editing && <CaseEditor suiteId={suite.id} testCase={editing === 'new' ? null : editing} readOnly={!canWrite}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); toast('Test case saved'); reload(); }} />}
      {settings && <SuiteSettings suite={suite} onClose={() => setSettings(false)} onSaved={() => { setSettings(false); toast('Suite saved'); reload(); }} />}
      {running && <RunDialog suite={suite} onClose={() => setRunning(false)} />}
    </>
  );
}

function caseTarget(c: TestCase): string {
  const d = c.definition as Record<string, unknown>;
  if (c.type === 'api') return `${d.method ?? 'GET'} ${d.url ?? ''}`;
  if (c.type === 'db') return String(d.sql ?? '');
  if (c.type === 'repo') return `${(d.checks as string[] | undefined)?.join(', ') ?? 'all checks'} · fail on ${String(d.failOn ?? 'high')}${d.repoUrl ? ` · ${String(d.repoUrl)}` : ''}`;
  if (c.type === 'ui') {
    const steps = (d.steps as unknown[] | undefined)?.length ?? 0;
    const vp = (d.viewports as string[] | undefined)?.join('/') ?? 'suite matrix';
    return `${steps} steps · ${vp}`;
  }
  return `${(d.steps as unknown[] | undefined)?.length ?? 0} manual steps`;
}

function CaseEditor({ suiteId, testCase, readOnly, onClose, onSaved }: { suiteId: string; testCase: TestCase | null; readOnly: boolean; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(testCase?.name ?? '');
  const [description, setDescription] = useState(testCase?.description ?? '');
  const [type, setType] = useState<CaseType>(testCase?.type ?? 'api');
  const [enabled, setEnabled] = useState(testCase?.enabled ?? true);
  const [def, setDef] = useState(JSON.stringify(testCase?.definition ?? CASE_TEMPLATES.api, null, 2));
  const [error, setError] = useState<unknown>();
  const history = useLoad(() => (testCase ? api.caseHistory(testCase.id) : Promise.resolve([])), [testCase?.id]);

  const changeType = (t: CaseType) => {
    setType(t);
    if (!testCase || window.confirm('Replace the definition with the template for this type?')) setDef(JSON.stringify(CASE_TEMPLATES[t], null, 2));
  };

  let parseError: string | null = null;
  try { JSON.parse(def); } catch (e) { parseError = (e as Error).message; }

  const save = async () => {
    setError(undefined);
    try {
      const body = { name, description, type, enabled, definition: JSON.parse(def) };
      if (testCase) await api.updateCase(testCase.id, body); else await api.createCase(suiteId, body);
      onSaved();
    } catch (e) { setError(e); }
  };

  return (
    <Modal wide title={testCase ? (readOnly ? testCase.name : `Edit "${testCase.name}"`) : 'New test case'} onClose={onClose}
      footer={readOnly ? <button className="btn" onClick={onClose}>Close</button> : <><button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={save} disabled={!name.trim() || Boolean(parseError)}>Save</button></>}>
      <div className="form-grid">
        <label className="field" style={{ gridColumn: 'span 2' }}>Name<input value={name} onChange={(e) => setName(e.target.value)} disabled={readOnly} /></label>
        <label className="field">Type
          <select value={type} onChange={(e) => changeType(e.target.value as CaseType)} disabled={readOnly}>
            {(['api', 'ui', 'db', 'manual', 'repo'] as const).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
        </label>
        <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 22 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={readOnly} />Enabled
        </label>
      </div>
      <label className="field">Description<input value={description} onChange={(e) => setDescription(e.target.value)} disabled={readOnly} /></label>
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr)' }}>
        <label className="field">Definition (JSON)
          <textarea rows={22} value={def} onChange={(e) => setDef(e.target.value)} spellCheck={false} readOnly={readOnly} />
          {parseError ? <span className="hint" style={{ color: 'var(--bad-ink)' }}>Invalid JSON: {parseError}</span>
            : <span className="hint">Use {'{{variable}}'} for environment variables, extracted values and built-ins ({'{{$timestamp}}'}, {'{{$uuid}}'}).</span>}
        </label>
        <div className="stack" style={{ gap: 8 }}>
          <div className="small" style={{ fontWeight: 600 }}>Reference</div>
          <pre style={{ maxHeight: 460, fontSize: 11.5 }}>{CASE_HELP[type]}</pre>
        </div>
      </div>
      {testCase && history.data && history.data.length > 0 && (
        <div>
          <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Recent results</div>
          <div className="row wrap" style={{ gap: 6 }}>
            {history.data.slice(0, 20).map((h) => (
              <Link key={h.id} to={`/runs/${h.run_id}`} title={`${h.variant} ${formatDuration(h.duration_ms)} ${h.error ?? ''}`} onClick={onClose}>
                <StatusBadge status={h.status} /> <span className="small muted">{timeAgo(h.created_at)}</span>
              </Link>
            ))}
          </div>
        </div>
      )}
      <ErrorBox error={error} />
    </Modal>
  );
}

function SuiteSettings({ suite, onClose, onSaved }: { suite: Suite; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(suite.name);
  const [description, setDescription] = useState(suite.description);
  const [category, setCategory] = useState(suite.category);
  const [cfg, setCfg] = useState<SuiteConfig>(suite.config);
  const [hooks, setHooks] = useState(JSON.stringify(suite.hooks, null, 2));
  const [error, setError] = useState<unknown>();
  const envs = useLoad(() => api.environments(), []);
  const toggleIn = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const save = async () => {
    setError(undefined);
    try {
      await api.updateSuite(suite.id, { name, description, category, config: cfg, hooks: JSON.parse(hooks) });
      onSaved();
    } catch (e) { setError(e); }
  };

  return (
    <Modal wide title="Suite settings" onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save}>Save</button></>}>
      <div className="form-grid">
        <label className="field">Name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field">Category
          <select value={category} onChange={(e) => setCategory(e.target.value as Suite['category'])}>
            {(['frontend', 'backend', 'integration', 'e2e'] as const).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
          </select>
        </label>
      </div>
      <label className="field">Description<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} style={{ fontFamily: 'inherit' }} /></label>
      <label className="field">Default environment
        <select value={cfg.environmentId ?? ''} onChange={(e) => setCfg({ ...cfg, environmentId: e.target.value || undefined })}>
          <option value="">None (first environment in the list)</option>
          {envs.data?.map((e) => <option key={e.id} value={e.id}>{e.name} - {e.base_url}</option>)}
        </select>
        <span className="hint">Preselected when you run this suite, and used by CI runs that do not name an environment</span></label>
      <div className="form-grid">
        <label className="field">Parallel tests<input type="number" min={1} max={32} value={cfg.concurrency ?? ''} placeholder="server default"
          onChange={(e) => setCfg({ ...cfg, concurrency: e.target.value ? Number(e.target.value) : undefined })} />
          <span className="hint">1 = sequential (needed when cases share extracted variables)</span></label>
        <label className="field">Retries on failure<input type="number" min={0} max={5} value={cfg.retries} onChange={(e) => setCfg({ ...cfg, retries: Number(e.target.value) })} />
          <span className="hint">A test that passes on retry is reported as flaky</span></label>
        <label className="field">Video recording
          <select value={cfg.recordVideo} onChange={(e) => setCfg({ ...cfg, recordVideo: e.target.value as SuiteConfig['recordVideo'] })}>
            <option value="off">Off</option><option value="on-failure">On failure</option><option value="always">Always</option>
          </select></label>
        <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 22 }}>
          <input type="checkbox" checked={cfg.autoDefects} onChange={(e) => setCfg({ ...cfg, autoDefects: e.target.checked })} />Log defects automatically on failure</label>
      </div>
      <div className="form-grid">
        <fieldset className="field" style={{ border: 0, padding: 0 }}><legend style={{ fontWeight: 500, fontSize: 13 }}>Browsers (UI tests)</legend>
          <div className="row">{['chromium', 'firefox', 'webkit'].map((b) => (
            <label key={b} className="row" style={{ gap: 4 }}><input type="checkbox" checked={cfg.browsers.includes(b)} onChange={() => setCfg({ ...cfg, browsers: toggleIn(cfg.browsers, b) })} />{b}</label>))}</div>
        </fieldset>
        <fieldset className="field" style={{ border: 0, padding: 0 }}><legend style={{ fontWeight: 500, fontSize: 13 }}>Viewports (UI tests)</legend>
          <div className="row">{['desktop', 'tablet', 'mobile'].map((v) => (
            <label key={v} className="row" style={{ gap: 4 }}><input type="checkbox" checked={cfg.viewports.includes(v)} onChange={() => setCfg({ ...cfg, viewports: toggleIn(cfg.viewports, v) })} />{v}</label>))}</div>
        </fieldset>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr)' }}>
        <label className="field">Setup / teardown hooks (JSON)<textarea rows={14} value={hooks} onChange={(e) => setHooks(e.target.value)} spellCheck={false} /></label>
        <pre style={{ fontSize: 11.5 }}>{HOOKS_HELP}</pre>
      </div>
      <ErrorBox error={error} />
    </Modal>
  );
}
