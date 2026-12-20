import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, withToken, type Defect } from '../api';
import { useAuth } from '../auth';
import { Empty, ErrorBox, formatDate, Icon, Modal, SeverityBadge, Spinner, timeAgo, useLoad, useToast } from '../components/ui';

const STATUS_LABEL: Record<Defect['status'], string> = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved', closed: 'Closed', wont_fix: "Won't fix" };
const STATUS_FILTERS = [['open,in_progress', 'Active'], ['resolved,closed,wont_fix', 'Done'], ['', 'All']] as const;

export function DefectsPage() {
  const [status, setStatus] = useState<string>('open,in_progress');
  const [severity, setSeverity] = useState('');
  const [q, setQ] = useState('');
  const { data, error, loading, reload } = useLoad(() => api.defects({ status, severity, q }), [status, severity, q]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const { canWrite } = useAuth();

  return (
    <>
      <div className="page-head">
        <div><h1>Defects</h1><div className="sub">Bugs captured from failing tests - with stack traces, payloads and screenshots</div></div>
        <span className="spacer" />
        {canWrite && <button className="btn primary" onClick={() => setCreating(true)}><Icon name="plus" />Log defect</button>}
      </div>
      <div className="row wrap" style={{ marginBottom: 16 }}>
        <div className="seg" role="group" aria-label="Status filter">
          {STATUS_FILTERS.map(([v, l]) => <button key={l} className={status === v ? 'on' : ''} onClick={() => setStatus(v)}>{l}</button>)}
        </div>
        <select value={severity} onChange={(e) => setSeverity(e.target.value)} style={{ width: 160 }} aria-label="Severity">
          <option value="">All severities</option>{['critical', 'major', 'minor', 'trivial'].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <input placeholder="Search title…" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} aria-label="Search" />
      </div>
      <ErrorBox error={error} />
      {loading && !data && <Spinner />}
      {data && (
        <div className="card table-wrap">
          {data.length ? (
            <table className="tbl">
              <thead><tr><th>Severity</th><th>Defect</th><th>Status</th><th className="num">Occurrences</th><th>Assignee</th><th>Updated</th></tr></thead>
              <tbody>{data.map((d) => (
                <tr key={d.id} className="clickable" onClick={() => setSelected(d.id)}>
                  <td><SeverityBadge severity={d.severity} /></td>
                  <td><div style={{ fontWeight: 500 }}>{d.title}</div><div className="small muted">{d.suite_name ?? 'Manual entry'}</div></td>
                  <td><span className="tag">{STATUS_LABEL[d.status]}</span></td>
                  <td className="num">{d.occurrences}</td>
                  <td className="muted">{d.assignee ?? '-'}</td>
                  <td>{timeAgo(d.updated_at)}</td>
                </tr>
              ))}</tbody>
            </table>
          ) : <Empty>No defects match these filters.</Empty>}
        </div>
      )}
      {selected && <DefectDetail id={selected} canWrite={canWrite} onClose={() => setSelected(null)} onChanged={reload} />}
      {creating && <NewDefect onClose={() => setCreating(false)} onCreated={() => { setCreating(false); reload(); }} />}
    </>
  );
}

function DefectDetail({ id, canWrite, onClose, onChanged }: { id: string; canWrite: boolean; onClose: () => void; onChanged: () => void }) {
  const { data: d, error, setData } = useLoad(() => api.defect(id), [id]);
  const toast = useToast();
  const update = async (patch: Partial<Defect>) => {
    try { const next = await api.updateDefect(id, patch); setData({ ...d!, ...next }); onChanged(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const remove = async () => {
    if (!window.confirm('Delete this defect?')) return;
    await api.deleteDefect(id); onChanged(); onClose();
  };
  return (
    <Modal wide title={d?.title ?? 'Defect'} onClose={onClose} footer={canWrite ? <><button className="btn danger" onClick={remove}><Icon name="trash" />Delete</button><span className="spacer" /><button className="btn" onClick={onClose}>Close</button></> : undefined}>
      <ErrorBox error={error} />
      {!d ? <Spinner /> : <>
        <div className="form-grid">
          <label className="field">Status<select value={d.status} disabled={!canWrite} onChange={(e) => update({ status: e.target.value as Defect['status'] })}>
            {Object.entries(STATUS_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label className="field">Severity<select value={d.severity} disabled={!canWrite} onChange={(e) => update({ severity: e.target.value as Defect['severity'] })}>
            {['critical', 'major', 'minor', 'trivial'].map((s) => <option key={s}>{s}</option>)}</select></label>
          <label className="field">Assignee<input defaultValue={d.assignee ?? ''} disabled={!canWrite} onBlur={(e) => e.target.value !== (d.assignee ?? '') && update({ assignee: e.target.value || null })} /></label>
        </div>
        <dl className="detail-grid">
          <dt>Suite</dt><dd>{d.suite_id ? <Link to={`/suites/${d.suite_id}`} onClick={onClose}>{d.suite_name}</Link> : '-'}</dd>
          <dt>Latest run</dt><dd>{d.run_id ? <Link to={`/runs/${d.run_id}`} onClick={onClose}>{d.run_id.slice(0, 8)}</Link> : '-'}</dd>
          <dt>Occurrences</dt><dd>{d.occurrences}</dd>
          <dt>Created</dt><dd>{formatDate(d.created_at)}{d.created_by_name ? ` by ${d.created_by_name}` : ' (automatic)'}</dd>
        </dl>
        {d.description && <div><div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>Description / error</div><pre>{d.description}</pre></div>}
        {d.screenshot && <div><div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>Failure screenshot</div>
          <a href={withToken(d.screenshot)} target="_blank" rel="noreferrer"><img src={withToken(d.screenshot)} alt="Failure screenshot" style={{ maxWidth: '100%', borderRadius: 8, border: '1px solid var(--border)' }} /></a></div>}
        {d.stack && <details><summary style={{ cursor: 'pointer', fontWeight: 600 }}>Stack trace</summary><pre style={{ marginTop: 8 }}>{d.stack}</pre></details>}
        {d.request != null && <details><summary style={{ cursor: 'pointer', fontWeight: 600 }}>Request payload</summary><pre style={{ marginTop: 8 }}>{JSON.stringify(d.request, null, 2)}</pre></details>}
        {d.response != null && <details><summary style={{ cursor: 'pointer', fontWeight: 600 }}>Response payload</summary><pre style={{ marginTop: 8 }}>{JSON.stringify(d.response, null, 2)}</pre></details>}
      </>}
    </Modal>
  );
}

function NewDefect({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [severity, setSeverity] = useState('major');
  const [assignee, setAssignee] = useState('');
  const [error, setError] = useState<unknown>();
  const create = async () => {
    try { await api.createDefect({ title, description, severity, assignee: assignee || null }); onCreated(); } catch (e) { setError(e); }
  };
  return (
    <Modal title="Log defect" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!title.trim()} onClick={create}>Log defect</button></>}>
      <label className="field">Title<input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <div className="form-grid">
        <label className="field">Severity<select value={severity} onChange={(e) => setSeverity(e.target.value)}>{['critical', 'major', 'minor', 'trivial'].map((s) => <option key={s}>{s}</option>)}</select></label>
        <label className="field">Assignee<input value={assignee} onChange={(e) => setAssignee(e.target.value)} /></label>
      </div>
      <label className="field">Description / steps to reproduce<textarea rows={6} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <ErrorBox error={error} />
    </Modal>
  );
}
