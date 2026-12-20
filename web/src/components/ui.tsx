import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { ResultStatus, RunStatus } from '../api';

// ---------------------------------------------------------------------------
// Icons (inline SVG, stroke-based)
// ---------------------------------------------------------------------------
const paths = {
  dashboard: 'M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z',
  layers: 'M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
  play: 'M6 4l14 8-14 8z',
  bug: 'M8 8V6a4 4 0 0 1 8 0v2M5 10h14v4a7 7 0 0 1-14 0zM12 10v11M2 13h3M19 13h3M3 7l3 3M21 7l-3 3M3 20l3-3M21 20l-3-3',
  globe: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  menu: 'M3 6h18M3 12h18M3 18h18',
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18M6 6l12 12',
  alert: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  refresh: 'M23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15',
  plus: 'M12 5v14M5 12h14',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  skip: 'M5 4l10 8-10 8zM19 5v14',
  hand: 'M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-6-2.4l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15',
  stop: 'M6 6h12v12H6z',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  external: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
} as const;
export type IconName = keyof typeof paths;

export function Icon({ name, size }: { name: IconName; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={name === 'play' || name === 'stop' ? 'currentColor' : 'none'} stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Status badge - colour is always paired with an icon and a label
// ---------------------------------------------------------------------------
const STATUS: Record<RunStatus | ResultStatus, { tone: string; icon: IconName; label: string }> = {
  passed: { tone: 'good', icon: 'check', label: 'Passed' },
  failed: { tone: 'bad', icon: 'x', label: 'Failed' },
  error: { tone: 'bad', icon: 'alert', label: 'Error' },
  flaky: { tone: 'warn', icon: 'alert', label: 'Flaky' },
  running: { tone: 'info', icon: 'refresh', label: 'Running' },
  queued: { tone: 'neutral', icon: 'clock', label: 'Queued' },
  skipped: { tone: 'neutral', icon: 'skip', label: 'Skipped' },
  pending: { tone: 'info', icon: 'hand', label: 'Manual' },
  cancelled: { tone: 'neutral', icon: 'stop', label: 'Cancelled' },
};
export function StatusBadge({ status }: { status: RunStatus | ResultStatus }) {
  const s = STATUS[status] ?? { tone: 'neutral', icon: 'clock', label: status };
  return <span className={`badge ${s.tone}`}><Icon name={s.icon} />{s.label}</span>;
}

const SEVERITY_TONE: Record<string, string> = { critical: 'bad', major: 'warn', minor: 'info', trivial: 'neutral' };
export function SeverityBadge({ severity }: { severity: string }) {
  return <span className={`badge ${SEVERITY_TONE[severity] ?? 'neutral'}`}>{severity[0]!.toUpperCase() + severity.slice(1)}</span>;
}

export const CATEGORY_LABEL: Record<string, string> = { frontend: 'Frontend', backend: 'Backend', integration: 'Integration', e2e: 'End-to-End' };
export const TYPE_LABEL: Record<string, string> = { api: 'API', ui: 'UI / E2E', db: 'Database', manual: 'Manual', repo: 'Repo audit' };
export const CategoryTag = ({ category }: { category: string }) => <span className="tag">{CATEGORY_LABEL[category] ?? category}</span>;

/** Proportional pass / flaky / fail / other bar. */
export function ResultBar({ passed, failed, flaky, total }: { passed: number; failed: number; flaky: number; total: number }) {
  if (!total) return <div className="progress" />;
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <div className="progress" title={`${passed} passed · ${flaky} flaky · ${failed} failed · ${total - passed - flaky - failed} other`}>
      {passed > 0 && <span style={{ width: pct(passed), background: 'var(--good)' }} />}
      {flaky > 0 && <span style={{ width: pct(flaky), background: 'var(--warn)' }} />}
      {failed > 0 && <span style={{ width: pct(failed), background: 'var(--bad)' }} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '-';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}
export const formatDate = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleString() : '-');

// ---------------------------------------------------------------------------
// Generic pieces
// ---------------------------------------------------------------------------
export function Modal({ title, onClose, children, footer, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head"><h2>{title}</h2><span className="spacer" /><button className="btn ghost sm" onClick={onClose} aria-label="Close"><Icon name="x" /></button></div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export const Spinner = () => <span className="spinner" role="status" aria-label="Loading" />;
export const Empty = ({ children }: { children: ReactNode }) => <div className="empty">{children}</div>;
export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error as { message?: string; details?: { path: string; message: string }[] };
  return (
    <div className="error-box">
      {e.message ?? String(error)}
      {e.details?.map((d, i) => <div key={i} className="small">• {d.path ? `${d.path}: ` : ''}{d.message}</div>)}
    </div>
  );
}

/** Load data with loading/error state and a reload function. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: unknown; loading: boolean; reload: () => void; setData: (d: T) => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    fn().then((d) => { if (alive) { setData(d); setError(undefined); } }).catch((e) => { if (alive) setError(e); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload, setData };
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------
interface Toast { id: number; message: string; kind: 'info' | 'error' }
const ToastContext = createContext<(message: string, kind?: 'info' | 'error') => void>(() => undefined);
export const useToast = () => useContext(ToastContext);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((message: string, kind: 'info' | 'error' = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toast-stack" aria-live="polite">{toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.message}</div>)}</div>
    </ToastContext.Provider>
  );
}
