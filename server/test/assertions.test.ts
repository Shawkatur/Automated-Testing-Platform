import { describe, expect, it } from 'vitest';
import { compare, evaluateAssertions, getPath } from '../src/engine/assertions.js';
import { interpolate, interpolateString } from '../src/engine/interpolate.js';
import { decryptSecret, encryptSecret, maskSecrets } from '../src/crypto.js';

describe('getPath', () => {
  const body = { data: { items: [{ id: 7, tags: ['a'] }] }, total: 1 };
  it('resolves dot, bracket and root paths', () => {
    expect(getPath(body, 'data.items[0].id')).toBe(7);
    expect(getPath(body, 'data.items.0.tags.0')).toBe('a');
    expect(getPath(body, '$.total')).toBe(1);
    expect(getPath(body, '$')).toBe(body);
    expect(getPath(body, 'data.items.length')).toBe(1);
    expect(getPath(body, 'nope.deeper')).toBeUndefined();
  });
});

describe('compare', () => {
  it.each([
    ['equals', { a: 1 }, { a: 1 }, true],
    ['equals', '5', 5, true],
    ['equals', 1, 2, false],
    ['contains', 'hello world', 'world', true],
    ['contains', [1, { x: 2 }], { x: 2 }, true],
    ['notContains', 'abc', 'z', true],
    ['exists', 0, undefined, true],
    ['notExists', undefined, undefined, true],
    ['gt', 3, 2, true],
    ['lte', 3, 2, false],
    ['matches', 'abc-123', '^abc-\\d+$', true],
    ['type', [], 'array', true],
    ['type', null, 'null', true],
    ['length', 'abcd', 4, true],
  ] as const)('%s(%j, %j) → %s', (op, actual, expected, ok) => {
    expect(compare(op, actual, expected) === null).toBe(ok);
  });
});

describe('evaluateAssertions', () => {
  it('evaluates status, latency, schema, header and jsonPath assertions', () => {
    const results = evaluateAssertions(
      [
        { type: 'status', equals: [200, 201] },
        { type: 'latency', lessThan: 100 },
        { type: 'schema', schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } },
        { type: 'header', name: 'Content-Type', op: 'contains', value: 'json' },
        { type: 'jsonPath', path: 'id', op: 'equals', value: 3 },
      ],
      { status: 201, durationMs: 150, headers: { 'content-type': 'application/json' }, body: { id: 'x' } },
    );
    expect(results.map((r) => r.passed)).toEqual([true, false, false, true, false]);
    expect(results[1]!.message).toContain('150ms');
    expect(results[2]!.message).toContain('must be integer');
  });

  it('evaluates rowCount', () => {
    const [r] = evaluateAssertions([{ type: 'rowCount', op: 'gte', value: 2 }], { rowCount: 1 });
    expect(r!.passed).toBe(false);
  });
});

describe('interpolation', () => {
  it('replaces variables deeply and leaves unknown placeholders intact', () => {
    const out = interpolate({ url: '{{baseUrl}}/x', list: ['{{ token }}', 1], missing: '{{nope}}' }, { baseUrl: 'http://h', token: 't' });
    expect(out).toEqual({ url: 'http://h/x', list: ['t', 1], missing: '{{nope}}' });
  });
  it('supports built-ins', () => {
    expect(interpolateString('{{$timestamp}}', {})).toMatch(/^\d{13}$/);
    expect(interpolateString('{{$uuid}}', {})).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('secrets', () => {
  it('round-trips AES-GCM encryption with random IVs', () => {
    const a = encryptSecret('s3cret');
    const b = encryptSecret('s3cret');
    expect(a).not.toBe(b);
    expect(a.startsWith('enc:v1:')).toBe(true);
    expect(decryptSecret(a)).toBe('s3cret');
  });
  it('detects tampering', () => {
    const enc = encryptSecret('value');
    const tampered = enc.slice(0, -2) + (enc.endsWith('A') ? 'BB' : 'AA');
    expect(() => decryptSecret(tampered)).toThrow();
  });
  it('masks secrets containing characters that JSON escapes', () => {
    const secret = 'p"ss\\wo\nrd';
    const masked = maskSecrets({ body: { password: secret }, log: `sent ${secret}` }, [secret]);
    expect(masked).toEqual({ body: { password: '••••••' }, log: 'sent ••••••' });
  });
  it('masks secret values in nested structures', () => {
    expect(maskSecrets({ h: { authorization: 'Bearer abc123' }, l: ['abc123'] }, ['abc123'])).toEqual({ h: { authorization: 'Bearer ••••••' }, l: ['••••••'] });
  });
});
