import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, type Category, type Suite } from '../api';
import { useAuth } from '../auth';
import { RunDialog } from '../components/RunDialog';
import { CATEGORY_LABEL, Empty, ErrorBox, formatDuration, Icon, Modal, ResultBar, Spinner, StatusBadge, timeAgo, useLoad } from '../components/ui';
import { useRealtime } from '../realtime';

const CATS: (Category | '')[] = ['', 'frontend', 'backend', 'integration', 'e2e'];

export function SuitesPage() {
  const [params, setParams] = useSearchParams();
  const category = params.get('category') ?? '';
  const { data, error, loading, reload } = useLoad(() => api.suites(category || undefined), [category]);
  const { canWrite } = useAuth();
  const [running, setRunning] = useState<Suite | null>(null);
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  useRealtime((e) => { if (e.type === 'run.updated') reload(); });

  return (
    <>
      <div className="page-head">
        <div><h1>Test suites</h1><div className="sub">Organise automated and manual tests by layer</div></div>
        <span className="spacer" />
        {canWrite && <button className="btn primary" onClick={() => setCreating(true)}><Icon name="plus" />New suite</button>}
      </div>
      <div className="seg" style={{ marginBottom: 16 }} role="group" aria-label="Category filter">
        {CATS.map((c) => <button key={c} className={category === c ? 'on' : ''} onClick={() => setParams(c ? { category: c } : {})}>{c ? CATEGORY_LABEL[c] : 'All'}</button>)}
      </div>
      <ErrorBox error={error} />
      {loading && !data && <Spinner />}
      {data && (
        <div className="card table-wrap">
          {data.length ? (
            <table className="tbl">
              <thead><tr><th>Suite</th><th>Category</th><th className="num">Cases</th><th>Last run</th><th style={{ width: 140 }}>Results</th><th className="num">Duration</th><th /></tr></thead>
              <tbody>
                {data.map((s) => (
                  <tr key={s.id} className="clickable" onClick={() => navigate(`/suites/${s.id}`)}>
                    <td><div style={{ fontWeight: 600 }}>{s.name}</div><div className="small muted" style={{ maxWidth: 520, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.description}</div></td>
                    <td><span className="tag">{CATEGORY_LABEL[s.category]}</span></td>
                    <td className="num">{s.case_count}</td>
                    <td>{s.last_run ? <div className="row" style={{ gap: 8 }}><StatusBadge status={s.last_run.status} /><span className="small muted">{timeAgo(s.last_run.created_at)}</span></div> : <span className="muted small">Never run</span>}</td>
                    <td>{s.last_run && <ResultBar passed={s.last_run.passed} failed={s.last_run.failed} flaky={s.last_run.flaky} total={s.last_run.total} />}</td>
                    <td className="num small">{formatDuration(s.last_run?.duration_ms)}</td>
                    <td className="num" onClick={(e) => e.stopPropagation()}>
                      {canWrite && <button className="btn sm" onClick={() => setRunning(s)}><Icon name="play" />Run</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty>No suites in this category yet.</Empty>}
        </div>
      )}
      {running && <RunDialog suite={running} onClose={() => setRunning(null)} />}
      {creating && <NewSuiteDialog onClose={() => setCreating(false)} onCreated={(s) => navigate(`/suites/${s.id}`)} defaultCategory={(category || 'backend') as Category} />}
    </>
  );
}

function NewSuiteDialog({ onClose, onCreated, defaultCategory }: { onClose: () => void; onCreated: (s: Suite) => void; defaultCategory: Category }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<Category>(defaultCategory);
  const [error, setError] = useState<unknown>();
  const create = async () => {
    try { onCreated(await api.createSuite({ name, description, category })); } catch (e) { setError(e); }
  };
  return (
    <Modal title="New test suite" onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!name.trim()} onClick={create}>Create suite</button></>}>
      <label className="field">Name<input value={name} onChange={(e) => setName(e.target.value)} autoFocus /></label>
      <label className="field">Category
        <select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
          {(['frontend', 'backend', 'integration', 'e2e'] as const).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
        </select>
      </label>
      <label className="field">Description<textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} style={{ fontFamily: 'inherit' }} /></label>
      <ErrorBox error={error} />
    </Modal>
  );
}
