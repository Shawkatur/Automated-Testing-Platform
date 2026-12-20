import AjvModule from 'ajv';
import { isDeepStrictEqual } from 'node:util';
import type { Assertion, CompareOp } from '../types.js';

const Ajv = AjvModule.default;
const ajv = new Ajv({ allErrors: true, strict: false });

export interface AssertionResult {
  /** `repo`: one check of a repository audit (see repo-scanner.ts). */
  type: Assertion['type'] | 'repo';
  description: string;
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  message?: string;
}

/** Resolve a path like `data.items[0].id`, `items.0.id` or `$` against a value. */
export function getPath(root: unknown, path: string): unknown {
  const clean = path.replace(/^\$\.?/, '');
  if (!clean) return root;
  const parts = clean.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur: unknown = root;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur) && p === 'length') { cur = cur.length; continue; }
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** Compare a value with an operator. Returns null on success or a failure message. */
export function compare(op: CompareOp, actual: unknown, expected: unknown): string | null {
  const num = (x: unknown) => (typeof x === 'number' ? x : Number(x));
  switch (op) {
    case 'equals':
      // Loose numeric/string equality helps with SQL counts returned as strings.
      if (isDeepStrictEqual(actual, expected) || (typeof expected !== 'object' && String(actual) === String(expected))) return null;
      return `expected ${fmt(expected)} but got ${fmt(actual)}`;
    case 'notEquals':
      return isDeepStrictEqual(actual, expected) ? `expected value to differ from ${fmt(expected)}` : null;
    case 'contains':
      if (typeof actual === 'string' && actual.includes(String(expected))) return null;
      if (Array.isArray(actual) && actual.some((a) => isDeepStrictEqual(a, expected))) return null;
      return `expected ${fmt(actual)} to contain ${fmt(expected)}`;
    case 'notContains':
      return compare('contains', actual, expected) === null ? `expected ${fmt(actual)} not to contain ${fmt(expected)}` : null;
    case 'exists':
      return actual === undefined ? 'expected value to exist' : null;
    case 'notExists':
      return actual === undefined ? null : `expected value not to exist, got ${fmt(actual)}`;
    case 'gt': return num(actual) > num(expected) ? null : `expected ${fmt(actual)} > ${fmt(expected)}`;
    case 'gte': return num(actual) >= num(expected) ? null : `expected ${fmt(actual)} >= ${fmt(expected)}`;
    case 'lt': return num(actual) < num(expected) ? null : `expected ${fmt(actual)} < ${fmt(expected)}`;
    case 'lte': return num(actual) <= num(expected) ? null : `expected ${fmt(actual)} <= ${fmt(expected)}`;
    case 'matches':
      return new RegExp(String(expected)).test(String(actual)) ? null : `expected ${fmt(actual)} to match /${String(expected)}/`;
    case 'type':
      return typeOf(actual) === expected ? null : `expected type ${fmt(expected)} but got ${typeOf(actual)}`;
    case 'length': {
      const len = (actual as { length?: unknown } | null)?.length;
      return len === num(expected) ? null : `expected length ${fmt(expected)} but got ${fmt(len)}`;
    }
  }
}

function fmt(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? 'undefined' : s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/** The subject an assertion list is evaluated against. */
export interface AssertionSubject {
  status?: number;
  durationMs?: number;
  headers?: Record<string, string>;
  /** Parsed body (API) or `{ rows, rowCount }` (DB). */
  body?: unknown;
  rowCount?: number;
}

export function evaluateAssertions(assertions: Assertion[], subject: AssertionSubject): AssertionResult[] {
  return assertions.map((a): AssertionResult => {
    try {
      switch (a.type) {
        case 'status': {
          const allowed = Array.isArray(a.equals) ? a.equals : [a.equals];
          const passed = subject.status !== undefined && allowed.includes(subject.status);
          return { type: a.type, description: `status is ${allowed.join(' | ')}`, passed, expected: a.equals, actual: subject.status,
            message: passed ? undefined : `expected status ${allowed.join(' or ')} but got ${subject.status}` };
        }
        case 'latency': {
          const passed = subject.durationMs !== undefined && subject.durationMs < a.lessThan;
          return { type: a.type, description: `response time < ${a.lessThan}ms`, passed, expected: a.lessThan, actual: subject.durationMs,
            message: passed ? undefined : `response took ${subject.durationMs}ms (limit ${a.lessThan}ms)` };
        }
        case 'schema': {
          const validate = ajv.compile(a.schema);
          const passed = validate(subject.body);
          return { type: a.type, description: 'body matches JSON schema', passed,
            message: passed ? undefined : ajv.errorsText(validate.errors, { dataVar: 'body' }) };
        }
        case 'header': {
          const actual = subject.headers?.[a.name.toLowerCase()];
          const msg = compare(a.op, actual, a.value);
          return { type: a.type, description: `header ${a.name} ${a.op}${a.value !== undefined ? ` ${fmt(a.value)}` : ''}`,
            passed: msg === null, expected: a.value, actual, message: msg ?? undefined };
        }
        case 'jsonPath': {
          const actual = getPath(subject.body, a.path);
          const msg = compare(a.op, actual, a.value);
          return { type: a.type, description: `${a.path} ${a.op}${a.value !== undefined ? ` ${fmt(a.value)}` : ''}`,
            passed: msg === null, expected: a.value, actual, message: msg ?? undefined };
        }
        case 'rowCount': {
          const msg = compare(a.op, subject.rowCount, a.value);
          return { type: a.type, description: `row count ${a.op} ${a.value}`, passed: msg === null, expected: a.value,
            actual: subject.rowCount, message: msg ?? undefined };
        }
      }
    } catch (err) {
      return { type: a.type, description: `${a.type} assertion`, passed: false, message: `assertion error: ${(err as Error).message}` };
    }
  });
}
