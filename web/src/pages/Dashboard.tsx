import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { DurationChart, OutcomesChart, PassRateChart } from '../components/charts';
import { CATEGORY_LABEL, Empty, ErrorBox, formatDuration, ResultBar, Spinner, StatusBadge, timeAgo, TYPE_LABEL, useLoad } from '../components/ui';
import { useRealtime } from '../realtime';

const RANGES = [7, 14, 30, 90];

export function DashboardPage() {
  const [days, setDays] = useState(14);
  const { data, error, loading, reload } = useLoad(() => api.overview(days), [days]);
  const navigate = useNavigate();
  // Refresh when any run reaches a final state.
  useRealtime((e) => { if (e.type === 'run.updated' && !['queued', 'running'].includes(e.run.status)) reload(); });

  return (
    <>
      <div className="page-head">
        <div><h1>Quality dashboard</h1><div className="sub">Health of your test suites over the last {days} days</div></div>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.map((r) => <button key={r} className={days === r ? 'on' : ''} onClick={() => setDays(r)}>{r}d</button>)}
        </div>
      </div>
      <ErrorBox error={error} />
      {!data && loading && <Spinner />}
      {data && (
        <div className="stack">
          <div className="grid kpis">
            <Kpi label="Pass rate" value={data.totals.passRate == null ? '-' : `${data.totals.passRate}%`} hint={`${data.totals.tests_passed + data.totals.tests_flaky} of ${data.totals.tests_passed + data.totals.tests_flaky + data.totals.tests_failed} tests`} />
            <Kpi label="Runs" value={data.totals.runs} hint={`${data.totals.runs_passed} passed · ${data.totals.runs_failed} failed`} />
            <Kpi label="Avg run duration" value={formatDuration(data.totals.avg_duration_ms || null)} hint="Wall-clock, parallel" />
            <Kpi label="Flaky results" value={data.totals.tests_flaky} hint={`${data.flakyTests.length} unstable test(s)`} />
            <Kpi label="Open defects" value={data.totals.openDefects} hint={`${data.totals.criticalDefects} critical`} to="/defects" />
            <Kpi label="Test inventory" value={data.totals.cases} hint={`in ${data.totals.suites} suites`} to="/suites" />
          </div>

          {data.totals.runs === 0 ? (
            <div className="card"><Empty>No runs in this period yet. Open <Link to="/suites">Test suites</Link> and press <strong>Run</strong> to populate the dashboard.</Empty></div>
          ) : (
            <>
              <div className="grid two">
                <PassRateChart data={data.trend} />
                <OutcomesChart data={data.trend} />
              </div>
              <div className="grid two">
                <DurationChart data={data.trend} />
                <div className="card">
                  <div className="card-head"><h2>Pass rate by category</h2></div>
                  <div className="card-body stack">
                    {data.byCategory.map((c) => {
                      const total = c.passed + c.failed + c.flaky;
                      return (
                        <div key={c.category}>
                          <div className="row small" style={{ marginBottom: 4 }}>
                            <strong>{CATEGORY_LABEL[c.category]}</strong><span className="muted">{c.runs} run(s)</span><span className="spacer" />
                            <span>{total ? Math.round(((c.passed + c.flaky) / total) * 100) : 0}%</span>
                            <span className="muted">({c.passed} passed · {c.flaky} flaky · {c.failed} failed)</span>
                          </div>
                          <ResultBar passed={c.passed} failed={c.failed} flaky={c.flaky} total={total} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </>
          )}

          <div className="grid two">
            <div className="card">
              <div className="card-head"><h2>Recent runs</h2><span className="spacer" /><Link to="/runs" className="small">View all</Link></div>
              <div className="card-body flush table-wrap">
                {data.recentRuns.length ? (
                  <table className="tbl"><tbody>
                    {data.recentRuns.map((r) => (
                      <tr key={r.id} className="clickable" onClick={() => navigate(`/runs/${r.id}`)}>
                        <td><StatusBadge status={r.status} /></td>
                        <td><div style={{ fontWeight: 500 }}>{r.suite_name}</div><div className="small muted">{timeAgo(r.created_at)} · {r.trigger}</div></td>
                        <td style={{ width: 120 }}><ResultBar passed={r.passed} failed={r.failed} flaky={r.flaky} total={r.total} /></td>
                        <td className="num small">{formatDuration(r.duration_ms)}</td>
                      </tr>
                    ))}
                  </tbody></table>
                ) : <Empty>No runs yet</Empty>}
              </div>
            </div>
            <div className="card">
              <div className="card-head"><h2>Flaky tests</h2><span className="small muted">passed only after retry, or mixed results</span></div>
              <div className="card-body flush table-wrap">
                {data.flakyTests.length ? (
                  <table className="tbl">
                    <thead><tr><th>Test</th><th className="num">Flaky</th><th className="num">Pass</th><th className="num">Fail</th></tr></thead>
                    <tbody>{data.flakyTests.map((f) => (
                      <tr key={f.case_id} className="clickable" onClick={() => navigate(`/suites/${f.suite_id}`)}>
                        <td><div style={{ fontWeight: 500 }}>{f.case_name}</div><div className="small muted">{f.suite_name}</div></td>
                        <td className="num">{f.flaky}</td><td className="num">{f.passed}</td><td className="num">{f.failed}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                ) : <Empty>No flaky tests detected 🎉</Empty>}
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h2>Slowest tests</h2></div>
            <div className="card-body flush table-wrap">
              {data.slowestTests.length ? (
                <table className="tbl">
                  <thead><tr><th>Test</th><th>Type</th><th>Suite</th><th className="num">Avg</th><th className="num">Max</th><th className="num">Executions</th></tr></thead>
                  <tbody>{data.slowestTests.map((s) => (
                    <tr key={s.case_id}><td>{s.case_name}</td><td><span className="tag">{TYPE_LABEL[s.case_type]}</span></td><td className="muted">{s.suite_name}</td>
                      <td className="num">{formatDuration(s.avg_ms)}</td><td className="num">{formatDuration(s.max_ms)}</td><td className="num">{s.executions}</td></tr>
                  ))}</tbody>
                </table>
              ) : <Empty>No data</Empty>}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Kpi({ label, value, hint, to }: { label: string; value: string | number; hint?: string; to?: string }) {
  const body = <div className="card kpi"><div className="label">{label}</div><div className="value">{value}</div>{hint && <div className="hint">{hint}</div>}</div>;
  return to ? <Link to={to} style={{ color: 'inherit', textDecoration: 'none' }}>{body}</Link> : body;
}
