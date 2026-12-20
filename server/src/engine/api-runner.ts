import type { ApiDefinition } from '../types.js';
import { evaluateAssertions, getPath, type AssertionResult } from './assertions.js';
import { interpolate, type Vars } from './interpolate.js';

const MAX_BODY_CHARS = 50_000;

export interface ApiOutcome {
  passed: boolean;
  error?: string;
  request: { method: string; url: string; headers: Record<string, string>; body?: unknown };
  response?: { status: number; statusText: string; headers: Record<string, string>; body: unknown; durationMs: number; truncated?: boolean };
  assertions: AssertionResult[];
  extracted: Vars;
}

/** Value of cookie `name` from Set-Cookie headers (for session-cookie backends: extract "$cookie:sid"). */
function cookieValue(setCookies: string[], name: string): string | undefined {
  for (const c of setCookies) {
    const [pair] = c.split(';');
    const eq = pair!.indexOf('=');
    if (eq > 0 && pair!.slice(0, eq).trim() === name) return pair!.slice(eq + 1).trim();
  }
  return undefined;
}

export function resolveUrl(url: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return baseUrl.replace(/\/$/, '') + (url.startsWith('/') ? url : `/${url}`);
}

/** Execute one HTTP request, evaluate assertions and extract variables. */
export async function runApi(rawDef: ApiDefinition, vars: Vars): Promise<ApiOutcome> {
  const def = interpolate(rawDef, vars);
  const url = new URL(resolveUrl(def.url, vars.baseUrl ?? ''));
  for (const [k, v] of Object.entries(def.query)) url.searchParams.set(k, v);

  const headers: Record<string, string> = { accept: 'application/json, */*', ...def.headers };
  if (def.auth?.type === 'bearer') headers.authorization = `Bearer ${def.auth.token}`;
  if (def.auth?.type === 'basic') headers.authorization = `Basic ${Buffer.from(`${def.auth.username}:${def.auth.password}`).toString('base64')}`;
  if (def.auth?.type === 'apiKey') headers[def.auth.header] = def.auth.value;

  let body: string | undefined;
  if (def.body !== undefined && def.body !== null && !['GET', 'HEAD'].includes(def.method)) {
    if (typeof def.body === 'string') body = def.body;
    else {
      body = JSON.stringify(def.body);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
  }
  const request = { method: def.method, url: url.toString(), headers, body: def.body };

  const started = performance.now();
  let res: Response;
  try {
    res = await fetch(url, { method: def.method, headers, body, signal: AbortSignal.timeout(def.timeoutMs), redirect: 'follow' });
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    const reason = e.name === 'TimeoutError' ? `Request timed out after ${def.timeoutMs}ms` : `Request failed: ${e.cause?.message ?? e.cause?.code ?? e.message}`;
    return { passed: false, error: reason, request, assertions: [], extracted: {} };
  }
  const text = await res.text();
  const durationMs = Math.round(performance.now() - started);

  let parsed: unknown = text;
  if (text && (res.headers.get('content-type')?.includes('json') || /^[\s]*[[{]/.test(text))) {
    try { parsed = JSON.parse(text); } catch { /* keep raw text */ }
  }
  const resHeaders = Object.fromEntries(res.headers.entries());
  const truncated = text.length > MAX_BODY_CHARS;
  const response = {
    status: res.status, statusText: res.statusText, headers: resHeaders, durationMs,
    body: truncated ? `${text.slice(0, MAX_BODY_CHARS)}… [truncated]` : parsed, truncated: truncated || undefined,
  };

  const assertions = evaluateAssertions(def.assertions, { status: res.status, durationMs, headers: resHeaders, body: parsed });
  const extracted: Vars = {};
  for (const ex of def.extract) {
    const v = ex.path.startsWith('$cookie:') ? cookieValue(res.headers.getSetCookie(), ex.path.slice(8))
      : ex.path.startsWith('$header:') ? res.headers.get(ex.path.slice(8)) ?? undefined
      : getPath(parsed, ex.path);
    if (v !== undefined) extracted[ex.var] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  const missing = def.extract.filter((ex) => !(ex.var in extracted)).map((ex) => ex.path);
  const failedAssertion = assertions.find((a) => !a.passed);
  const error = failedAssertion?.message ?? (missing.length ? `Could not extract ${missing.join(', ')} from response` : undefined);
  return { passed: !error, error, request, response, assertions, extracted };
}
