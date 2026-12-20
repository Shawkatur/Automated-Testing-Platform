import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Empty, ErrorBox, formatDate, formatDuration, ResultBar, Spinner, StatusBadge, timeAgo, useLoad } from '../components/ui';
import { useRealtime } from '../realtime';

const STATUSES = ['', 'running', 'queued', 'passed', 'failed', 'error', 'cancelled'];

export function RunsPage() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const { data, error, loading, setData } = useLoad(() => api.runs({ status: status || undefined, limit: 200 }), [status]);
  const navigate = useNavigate();

  useRealtime((e) => {
    if (e.type !== 'run.updated' || !data) return;
    const exists = data.some((r) => r.id === e.run.id);
    if (exists) setData(data.map((r) => (r.id === e.run.id ? { ...r, ...e.run } : r)));
    else if (!status || e.run.status === status) setData([e.run, ...data]);
  });

  return (
    <>
      <div className="page-head"><div><h1>Runs</h1><div className="sub">Execution history across all suites - updates live</div></div></div>
      <div className="seg" style={{ marginBottom: 16 }} role="group" aria-label="Status filter">
        {STATUSES.map((s) => <button key={s} className={status === s ? 'on' : ''} onClick={() => setParams(s ? { status: s } : {})}>{s ? s[0]!.toUpperCase() + s.slice(1) : 'All'}</button>)}
      </div>
      <ErrorBox error={error} />
      {loading && !data && <Spinner />}
      {data && (
        <div className="card table-wrap">
          {data.length ? (
            <table className="tbl">
              <thead><tr><th>Status</th><th>Suite</th><th>Environment</th><th>Trigger</th><th>Started</th><th style={{ width: 140 }}>Results</th><th className="num">Tests</th><th className="num">Duration</th></tr></thead>
              <tbody>{data.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => navigate(`/runs/${r.id}`)}>
                  <td><StatusBadge status={r.status} /></td>
                  <td style={{ fontWeight: 500 }}>{r.suite_name}</td>
                  <td className="muted">{r.environment_name}</td>
                  <td><span className="tag">{r.trigger}</span></td>
                  <td title={formatDate(r.created_at)}>{timeAgo(r.created_at)}</td>
                  <td><ResultBar passed={r.passed} failed={r.failed} flaky={r.flaky} total={r.total} /></td>
                  <td className="num small">{r.passed}/{r.total}{r.failed ? <span style={{ color: 'var(--bad-ink)' }}> · {r.failed}✗</span> : null}</td>
                  <td className="num">{formatDuration(r.duration_ms)}</td>
                </tr>
              ))}</tbody>
            </table>
          ) : <Empty>No runs match this filter.</Empty>}
        </div>
      )}
    </>
  );
}
