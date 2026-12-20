import { useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { TrendPoint } from '../api';
import { formatDuration } from './ui';

const axis = { stroke: 'var(--text-2)', fontSize: 11, tickLine: false, axisLine: false } as const;
const shortDay = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** Card with a chart ↔ table toggle (the table view is the accessible fallback for every chart). */
export function ChartCard({ title, subtitle, legend, chart, table }: { title: string; subtitle?: string; legend?: ReactNode; chart: ReactNode; table: ReactNode }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <div className="card">
      <div className="card-head">
        <div><h2>{title}</h2>{subtitle && <div className="small muted">{subtitle}</div>}</div>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="View">
          <button className={view === 'chart' ? 'on' : ''} onClick={() => setView('chart')}>Chart</button>
          <button className={view === 'table' ? 'on' : ''} onClick={() => setView('table')}>Table</button>
        </div>
      </div>
      <div className="card-body">
        {view === 'chart' ? <>{legend}<div style={{ height: 220 }}>{chart}</div></> : <div className="table-wrap" style={{ maxHeight: 260 }}>{table}</div>}
      </div>
    </div>
  );
}

function TooltipBox({ label, rows }: { label: string; rows: { name: string; value: string; color?: string }[] }) {
  return (
    <div className="chart-tooltip">
      <div className="t">{label}</div>
      {rows.map((r) => (
        <div key={r.name} className="row" style={{ gap: 6 }}>
          {r.color && <i style={{ width: 8, height: 8, borderRadius: 2, background: r.color, display: 'inline-block' }} />}
          <span className="muted">{r.name}</span><span className="spacer" /><strong>{r.value}</strong>
        </div>
      ))}
    </div>
  );
}

type TipProps = { active?: boolean; label?: unknown; payload?: readonly { payload?: unknown }[] };
/** Adapt a per-point renderer to recharts' tooltip content signature. */
const tip = (render: (p: TrendPoint, label: string) => ReactNode) => ({ active, payload, label }: TipProps) => {
  const point = payload?.[0]?.payload as TrendPoint | undefined;
  return active && point ? render(point, shortDay(String(label))) : null;
};

export function PassRateChart({ data }: { data: TrendPoint[] }) {
  return (
    <ChartCard
      title="Pass rate"
      subtitle="Share of executed tests that passed (flaky counts as passed), per day"
      chart={
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -12 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="day" tickFormatter={shortDay} {...axis} minTickGap={24} />
            <YAxis domain={[0, 100]} tickFormatter={(v: number) => `${v}%`} {...axis} />
            <Tooltip cursor={{ stroke: 'var(--text-2)', strokeDasharray: '3 3' }}
              content={tip((p, label) => (
                <TooltipBox label={label} rows={[
                  { name: 'Pass rate', value: p.passRate == null ? 'no runs' : `${p.passRate}%` },
                  { name: 'Runs', value: String(p.runs) },
                ]} />))} />
            <Line type="monotone" dataKey="passRate" stroke="var(--series-1)" strokeWidth={2} connectNulls
              dot={{ r: 3, fill: 'var(--series-1)', stroke: 'var(--surface)', strokeWidth: 2 }} activeDot={{ r: 5, stroke: 'var(--surface)', strokeWidth: 2 }} />
          </LineChart>
        </ResponsiveContainer>
      }
      table={<TrendTable data={data} cols={[['Pass rate', (p) => (p.passRate == null ? '-' : `${p.passRate}%`)], ['Runs', (p) => String(p.runs)]]} />}
    />
  );
}

const OUTCOMES = [
  { key: 'passed', label: 'Passed', color: 'var(--good)' },
  { key: 'flaky', label: 'Flaky', color: 'var(--warn)' },
  { key: 'failed', label: 'Failed', color: 'var(--bad)' },
] as const;

export function OutcomesChart({ data }: { data: TrendPoint[] }) {
  return (
    <ChartCard
      title="Test outcomes"
      subtitle="Executed tests per day"
      legend={<div className="legend" style={{ marginBottom: 8 }}>{OUTCOMES.map((o) => <span key={o.key}><i style={{ background: o.color }} />{o.label}</span>)}</div>}
      chart={
        <ResponsiveContainer>
          <BarChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -12 }} barCategoryGap="25%">
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="day" tickFormatter={shortDay} {...axis} minTickGap={24} />
            <YAxis allowDecimals={false} {...axis} />
            <Tooltip cursor={{ fill: 'var(--surface-2)' }}
              content={tip((p, label) => <TooltipBox label={label} rows={OUTCOMES.map((o) => ({ name: o.label, value: String(p[o.key]), color: o.color }))} />)} />
            {OUTCOMES.map((o, i) => (
              <Bar key={o.key} dataKey={o.key} stackId="a" fill={o.color} stroke="var(--surface)" strokeWidth={1}
                radius={i === OUTCOMES.length - 1 ? [4, 4, 0, 0] : 0} maxBarSize={28} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      }
      table={<TrendTable data={data} cols={OUTCOMES.map((o) => [o.label, (p: TrendPoint) => String(p[o.key])] as [string, (p: TrendPoint) => string])} />}
    />
  );
}

export function DurationChart({ data }: { data: TrendPoint[] }) {
  return (
    <ChartCard
      title="Execution duration"
      subtitle="Average run duration per day"
      chart={
        <ResponsiveContainer>
          <BarChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -4 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="day" tickFormatter={shortDay} {...axis} minTickGap={24} />
            <YAxis tickFormatter={(v: number) => formatDuration(v)} {...axis} width={56} />
            <Tooltip cursor={{ fill: 'var(--surface-2)' }}
              content={tip((p, label) => <TooltipBox label={label} rows={[{ name: 'Avg duration', value: formatDuration(p.avgDurationMs) }, { name: 'Runs', value: String(p.runs) }]} />)} />
            <Bar dataKey="avgDurationMs" fill="var(--series-1)" radius={[4, 4, 0, 0]} maxBarSize={28} />
          </BarChart>
        </ResponsiveContainer>
      }
      table={<TrendTable data={data} cols={[['Avg duration', (p) => formatDuration(p.avgDurationMs)], ['Runs', (p) => String(p.runs)]]} />}
    />
  );
}

function TrendTable({ data, cols }: { data: TrendPoint[]; cols: [string, (p: TrendPoint) => string][] }) {
  return (
    <table className="tbl">
      <thead><tr><th>Day</th>{cols.map(([c]) => <th key={c} className="num">{c}</th>)}</tr></thead>
      <tbody>{[...data].reverse().filter((d) => d.runs > 0).map((d) => (
        <tr key={d.day}><td>{shortDay(d.day)}</td>{cols.map(([c, f]) => <td key={c} className="num">{f(d)}</td>)}</tr>
      ))}</tbody>
    </table>
  );
}
