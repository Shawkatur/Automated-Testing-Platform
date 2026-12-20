// Typed client for the QualityHub REST API.

export type Role = 'admin' | 'qa_engineer' | 'viewer';
export type Category = 'frontend' | 'backend' | 'integration' | 'e2e';
export type CaseType = 'api' | 'ui' | 'db' | 'manual' | 'repo';
export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'error';
export type ResultStatus = 'queued' | 'running' | 'passed' | 'failed' | 'flaky' | 'skipped' | 'pending' | 'error';

export interface User { id: string; email: string; name: string; role: Role; created_at?: string }

export interface SuiteConfig {
  concurrency?: number; retries: number; browsers: string[]; viewports: string[];
  recordVideo: 'off' | 'on-failure' | 'always'; autoDefects: boolean;
  /** Preselected in the Run window; used when a run names no environment. */
  environmentId?: string;
}
export interface Suite {
  id: string; name: string; description: string; category: Category; config: SuiteConfig;
  hooks: { beforeAll: unknown[]; afterAll: unknown[] }; created_at: string; updated_at: string;
  case_count?: number; last_run?: Pick<Run, 'id' | 'status' | 'total' | 'passed' | 'failed' | 'flaky' | 'duration_ms' | 'created_at'> | null;
  cases?: TestCase[];
}
export interface TestCase {
  id: string; suite_id: string; name: string; description: string; type: CaseType;
  definition: Record<string, unknown>; enabled: boolean; position: number;
}
export interface Run {
  id: string; suite_id: string; suite_name: string; category: Category; environment_id: string | null; environment_name: string;
  status: RunStatus; trigger: string; triggered_by_name?: string | null; total: number; passed: number; failed: number; flaky: number;
  skipped: number; pending: number; duration_ms: number | null; meta: Record<string, unknown>; error: string | null;
  created_at: string; started_at: string | null; finished_at: string | null;
}
export interface AssertionResult { type: string; description: string; passed: boolean; expected?: unknown; actual?: unknown; message?: string }
export interface Artifact { kind: 'screenshot' | 'video'; name: string; path: string }
export interface RunResult {
  id: string; run_id: string; case_id: string | null; case_name: string; case_type: CaseType; variant: string; position: number;
  status: ResultStatus; attempts: number; duration_ms: number | null; error: string | null; stack: string | null;
  request: unknown; response: unknown; assertions: AssertionResult[]; artifacts: Artifact[]; logs: string[]; notes: string | null;
}
export interface RunDetail extends Run { results: RunResult[] }
export interface LogEntry { id?: number; ts: string; level: string; message: string }

/** A named sign-in (patient, doctor, admin, ...). Its fields are environment variables "<name>.<field>". */
export interface Account {
  name: string; description?: string;
  uiLogin?: { steps: unknown[]; timeoutMs?: number };
  apiLogin?: Record<string, unknown>;
  apiHeaders?: Record<string, string>;
}
export interface Environment {
  id: string; name: string; base_url: string; description: string; variable_count?: number; account_count?: number;
  /** Git repository audited by "repo" test cases. */
  repo_url?: string; repo_branch?: string;
  variables?: { key: string; value: string; isSecret: boolean }[];
  accounts?: Account[];
}
export interface Defect {
  id: string; title: string; description: string; severity: 'critical' | 'major' | 'minor' | 'trivial';
  status: 'open' | 'in_progress' | 'resolved' | 'closed' | 'wont_fix'; occurrences: number;
  suite_id: string | null; suite_name?: string | null; case_id: string | null; run_id: string | null; result_id: string | null;
  stack?: string | null; request?: unknown; response?: unknown; screenshot: string | null; assignee: string | null;
  created_at: string; updated_at: string; created_by_name?: string | null; category?: string;
}
export interface ApiToken { id: string; name: string; prefix: string; created_at: string; last_used_at: string | null; owner: string }

export interface TrendPoint { day: string; runs: number; passed: number; failed: number; flaky: number; passRate: number | null; avgDurationMs: number | null }
export interface Overview {
  days: number;
  totals: { runs: number; runs_passed: number; runs_failed: number; tests_passed: number; tests_failed: number; tests_flaky: number;
    avg_duration_ms: number; suites: number; cases: number; passRate: number | null; openDefects: number; criticalDefects: number };
  trend: TrendPoint[];
  flakyTests: { case_id: string; case_name: string; suite_name: string; suite_id: string; executions: number; flaky: number; passed: number; failed: number }[];
  slowestTests: { case_id: string; case_name: string; case_type: string; suite_name: string; avg_ms: number; max_ms: number; executions: number }[];
  byCategory: { category: Category; runs: number; passed: number; failed: number; flaky: number }[];
  recentRuns: Run[];
}

const TOKEN_KEY = 'qh_token';
export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null): void => { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); };

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: { path: string; message: string }[]) { super(message); }
}

let onUnauthorized: () => void = () => undefined;
export const setUnauthorizedHandler = (fn: () => void): void => { onUnauthorized = fn; };

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  if (res.status === 401 && !path.startsWith('/api/auth/login')) onUnauthorized();
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? res.statusText, body.details);
  return body as T;
}

const send = <T>(method: string, path: string, body?: unknown) => request<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

/** Append the session token so <img>, <video> and download links are authorised. */
export const withToken = (url: string): string => `${url}${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(getToken() ?? '')}`;

export const api = {
  login: (email: string, password: string) => send<{ token: string; user: User }>('POST', '/api/auth/login', { email, password }),
  me: () => request<{ user: User }>('/api/auth/me'),
  changePassword: (currentPassword: string, newPassword: string) => send<undefined>('POST', '/api/auth/password', { currentPassword, newPassword }),

  overview: (days: number) => request<Overview>(`/api/stats/overview?days=${days}`),

  suites: (category?: string) => request<Suite[]>(`/api/suites${category ? `?category=${category}` : ''}`),
  suite: (id: string) => request<Suite>(`/api/suites/${id}`),
  createSuite: (s: Partial<Suite>) => send<Suite>('POST', '/api/suites', s),
  updateSuite: (id: string, s: Partial<Suite>) => send<Suite>('PUT', `/api/suites/${id}`, s),
  deleteSuite: (id: string) => send<undefined>('DELETE', `/api/suites/${id}`),
  runSuite: (id: string, environmentId?: string | null) => send<Run>('POST', `/api/suites/${id}/run`, { environmentId: environmentId || null }),

  createCase: (suiteId: string, c: Partial<TestCase>) => send<TestCase>('POST', `/api/suites/${suiteId}/cases`, c),
  updateCase: (id: string, c: Partial<TestCase>) => send<TestCase>('PUT', `/api/cases/${id}`, c),
  toggleCase: (id: string, enabled: boolean) => send<TestCase>('PATCH', `/api/cases/${id}`, { enabled }),
  deleteCase: (id: string) => send<undefined>('DELETE', `/api/cases/${id}`),
  reorderCases: (suiteId: string, ids: string[]) => send<undefined>('PUT', `/api/suites/${suiteId}/cases/order`, { ids }),
  caseHistory: (id: string) => request<{ id: string; run_id: string; status: ResultStatus; duration_ms: number | null; variant: string; error: string | null; created_at: string }[]>(`/api/cases/${id}/history`),

  runs: (params: { suiteId?: string; status?: string; limit?: number } = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    return request<Run[]>(`/api/runs?${q}`);
  },
  run: (id: string) => request<RunDetail>(`/api/runs/${id}`),
  runLogs: (id: string) => request<LogEntry[]>(`/api/runs/${id}/logs`),
  cancelRun: (id: string) => send<undefined>('POST', `/api/runs/${id}/cancel`),
  rerun: (id: string) => send<Run>('POST', `/api/runs/${id}/rerun`),
  deleteRun: (id: string) => send<undefined>('DELETE', `/api/runs/${id}`),
  recordResult: (runId: string, resultId: string, status: 'passed' | 'failed' | 'skipped', notes: string) =>
    send<RunResult>('PATCH', `/api/runs/${runId}/results/${resultId}`, { status, notes }),

  environments: () => request<Environment[]>('/api/environments'),
  environment: (id: string) => request<Environment>(`/api/environments/${id}`),
  createEnvironment: (e: unknown) => send<Environment>('POST', '/api/environments', e),
  updateEnvironment: (id: string, e: unknown) => send<Environment>('PUT', `/api/environments/${id}`, e),
  deleteEnvironment: (id: string) => send<undefined>('DELETE', `/api/environments/${id}`),

  defects: (params: { status?: string; severity?: string; q?: string } = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
    return request<Defect[]>(`/api/defects?${q}`);
  },
  defect: (id: string) => request<Defect>(`/api/defects/${id}`),
  createDefect: (d: { title: string; description?: string; severity?: string; resultId?: string | null; assignee?: string | null }) => send<Defect>('POST', '/api/defects', d),
  updateDefect: (id: string, d: Partial<Defect>) => send<Defect>('PATCH', `/api/defects/${id}`, d),
  deleteDefect: (id: string) => send<undefined>('DELETE', `/api/defects/${id}`),

  users: () => request<User[]>('/api/users'),
  createUser: (u: { email: string; name: string; role: Role; password: string }) => send<User>('POST', '/api/users', u),
  updateUser: (id: string, u: Partial<{ name: string; role: Role; password: string }>) => send<User>('PATCH', `/api/users/${id}`, u),
  deleteUser: (id: string) => send<undefined>('DELETE', `/api/users/${id}`),

  tokens: () => request<ApiToken[]>('/api/tokens'),
  createToken: (name: string) => send<{ id: string; name: string; token: string }>('POST', '/api/tokens', { name }),
  deleteToken: (id: string) => send<undefined>('DELETE', `/api/tokens/${id}`),
};
