import { randomUUID } from 'node:crypto';

export type Vars = Record<string, string>;

const TOKEN_RE = /\{\{\s*([\w.$-]+)\s*\}\}/g;

function builtin(name: string): string | undefined {
  switch (name) {
    case '$timestamp': return String(Date.now());
    case '$isoDate': return new Date().toISOString();
    case '$uuid': return randomUUID();
    case '$randomInt': return String(Math.floor(Math.random() * 1_000_000));
    default: return undefined;
  }
}

/** Replace `{{name}}` placeholders with variables or built-ins ($timestamp, $isoDate, $uuid, $randomInt). Unknown names are left as-is. */
export function interpolateString(input: string, vars: Vars): string {
  return input.replace(TOKEN_RE, (match, name: string) => {
    const v = vars[name];
    if (v === undefined) return builtin(name) ?? match;
    // A variable's value may itself use built-ins, e.g. an account email "qa-{{$uuid}}@example.com".
    return v.includes('{{') ? v.replace(TOKEN_RE, (m, n: string) => (n.startsWith('$') ? builtin(n) ?? m : m)) : v;
  });
}

/** Deep-interpolate strings inside arbitrary JSON-like values. */
export function interpolate<T>(value: T, vars: Vars): T {
  if (typeof value === 'string') return interpolateString(value, vars) as T;
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars)])) as T;
  }
  return value;
}
