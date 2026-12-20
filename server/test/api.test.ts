/**
 * Integration tests: the real Express app + WebSocket-free HTTP server on an ephemeral port,
 * an in-memory PGlite database, the seeded demo suites and the real execution engine.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.QH_SKIP_DOTENV = '1';
process.env.ARTIFACTS_DIR = mkdtempSync(join(tmpdir(), 'qh-artifacts-'));
process.env.SEED_DEMO = 'true';
process.env.ADMIN_PASSWORD = 'admin-pass-123';

const { createApp } = await import('../src/app.js');
const { initDb, closeDb, db } = await import('../src/db/index.js');
const { ensureAdmin, seedDemo } = await import('../src/seed.js');
const { runQueue } = await import('../src/engine/queue.js');

let server: Server;
let baseUrl: string;
let admin: string;
let viewer: string;
let ciToken: string;
let envId: string;

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function login(email: string, password: string): Promise<string> {
  const res = await request(server).post('/api/auth/login').send({ email, password }).expect(200);
  return res.body.token as string;
}

async function runAndWait(suite: string): Promise<{ run: Record<string, unknown> & { results: Record<string, unknown>[] } }> {
  const trigger = await request(server).post('/api/ci/trigger').set(auth(ciToken)).send({ suites: [suite], environment: envId }).expect(202);
  await runQueue.idle();
  const run = await request(server).get(`/api/runs/${trigger.body.runs[0].id}`).set(auth(admin)).expect(200);
  return { run: run.body };
}

beforeAll(async () => {
  await initDb({ pgliteDir: null });
  await ensureAdmin();
  await seedDemo();
  server = createServer(createApp());
  await new Promise<void>((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  admin = await login('admin@qualityhub.local', 'admin-pass-123');
  viewer = await login('viewer@qualityhub.local', 'viewer123');
  ciToken = (await request(server).post('/api/tokens').set(auth(admin)).send({ name: 'test' }).expect(201)).body.token;
  // Point a test environment at this ephemeral server.
  const env = await request(server).post('/api/environments').set(auth(admin)).send({
    name: 'Test', baseUrl, variables: [{ key: 'demoEmail', value: 'demo@example.com' }, { key: 'demoPassword', value: 'demo123', isSecret: true }],
  }).expect(201);
  envId = env.body.id;
});

afterAll(async () => {
  await runQueue.idle();
  await new Promise((r) => server.close(r));
  await closeDb();
});

describe('authentication & RBAC', () => {
  it('rejects bad credentials and anonymous calls', async () => {
    await request(server).post('/api/auth/login').send({ email: 'admin@qualityhub.local', password: 'nope' }).expect(401);
    await request(server).get('/api/suites').expect(401);
    await request(server).get('/api/suites').set(auth('garbage')).expect(401);
  });
  it('lets viewers read but not write', async () => {
    await request(server).get('/api/suites').set(auth(viewer)).expect(200);
    await request(server).post('/api/suites').set(auth(viewer)).send({ name: 'x', category: 'backend' }).expect(403);
    await request(server).get('/api/users').set(auth(viewer)).expect(403);
  });
  it('accepts API tokens', async () => {
    const me = await request(server).get('/api/auth/me').set(auth(ciToken)).expect(200);
    expect(me.body.user.via).toBe('api_token');
  });
});

describe('environment secrets', () => {
  it('are encrypted at rest and never returned', async () => {
    const res = await request(server).get(`/api/environments/${envId}`).set(auth(admin)).expect(200);
    const secret = res.body.variables.find((v: { key: string }) => v.key === 'demoPassword');
    expect(secret.value).not.toContain('demo123');
    const [row] = await db().query<{ value: string }>("SELECT value FROM environment_variables WHERE environment_id = $1 AND key = 'demoPassword'", [envId]);
    expect(row!.value.startsWith('enc:v1:')).toBe(true);
  });
  it('keep their stored value when re-saved without one', async () => {
    const before = await db().query<{ value: string }>("SELECT value FROM environment_variables WHERE environment_id = $1 AND key = 'demoPassword'", [envId]);
    await request(server).put(`/api/environments/${envId}`).set(auth(admin)).send({
      name: 'Test', baseUrl, variables: [{ key: 'demoEmail', value: 'demo@example.com' }, { key: 'demoPassword', isSecret: true }],
    }).expect(200);
    const after = await db().query<{ value: string }>("SELECT value FROM environment_variables WHERE environment_id = $1 AND key = 'demoPassword'", [envId]);
    expect(after[0]!.value).toBe(before[0]!.value);
  });
  const secretRows = (id: string) => db().query<{ key: string; value: string }>('SELECT key, value FROM environment_variables WHERE environment_id = $1 ORDER BY key', [id]);
  it('are not lost when a save is rejected (duplicate keys)', async () => {
    const env = await request(server).post('/api/environments').set(auth(admin)).send({
      name: 'Dup', baseUrl, variables: [{ key: 'API_KEY', value: 'k-secret', isSecret: true }, { key: 'A', value: '1' }],
    }).expect(201);
    const before = await secretRows(env.body.id);
    const res = await request(server).put(`/api/environments/${env.body.id}`).set(auth(admin)).send({
      name: 'Dup', baseUrl, variables: [{ key: 'A', value: '1' }, { key: 'A', value: '2' }, { key: 'API_KEY', isSecret: true }],
    }).expect(400);
    expect(JSON.stringify(res.body)).toContain('more than once');
    expect(await secretRows(env.body.id)).toEqual(before);
  });
  it('keep their value when renamed, and are never silently emptied', async () => {
    const env = await request(server).post('/api/environments').set(auth(admin)).send({
      name: 'Rename', baseUrl, variables: [{ key: 'patient.password', value: 'p"ss\\word', isSecret: true }],
    }).expect(201);
    const [before] = await secretRows(env.body.id);
    await request(server).put(`/api/environments/${env.body.id}`).set(auth(admin)).send({
      name: 'Rename', baseUrl, variables: [{ key: 'doctor.password', isSecret: true, previousKey: 'patient.password' }],
    }).expect(200);
    const [after] = await secretRows(env.body.id);
    expect(after).toEqual({ key: 'doctor.password', value: before!.value });
    // No value and nothing stored under that name: refuse instead of storing an empty secret.
    await request(server).put(`/api/environments/${env.body.id}`).set(auth(admin)).send({
      name: 'Rename', baseUrl, variables: [{ key: 'nurse.password', isSecret: true }],
    }).expect(400);
    expect((await secretRows(env.body.id))[0]).toEqual(after);
  });
});

describe('environment accounts', () => {
  it('sign in once per run and are reused by UI (loginAs, login step) and API ("as") tests', async () => {
    const env = await request(server).post('/api/environments').set(auth(admin)).send({
      name: 'Accounts test', baseUrl,
      variables: [{ key: 'member.email', value: 'demo@example.com' }, { key: 'member.password', value: 'demo123', isSecret: true }],
      accounts: [{
        name: 'member', description: 'TaskNest user',
        uiLogin: { steps: [
          { action: 'goto', url: '/demo#/login' }, { action: 'fill', selector: '#email', value: '{{account.email}}' },
          { action: 'fill', selector: '#password', value: '{{account.password}}' }, { action: 'click', selector: '#login-btn' },
          { action: 'expectVisible', selector: '#todos-view' }] },
        apiLogin: { method: 'POST', url: '/demo/api/login', body: { email: '{{account.email}}', password: '{{account.password}}' },
          assertions: [{ type: 'status', equals: 200 }], extract: [{ var: 'token', path: 'token' }] },
        apiHeaders: { Authorization: 'Bearer {{account.token}}' },
      }],
    }).expect(201);
    expect(env.body.accounts[0].name).toBe('member');
    expect(env.body.variables.find((v: { key: string }) => v.key === 'member.password').value).not.toContain('demo123');

    const suite = await request(server).post('/api/suites').set(auth(admin)).send({ name: 'Accounts suite', category: 'e2e', config: { concurrency: 2 } }).expect(201);
    const add = (name: string, type: string, definition: unknown) =>
      request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin)).send({ name, type, definition }).expect(201);
    await add('UI starts signed in (loginAs)', 'ui', { loginAs: 'member', steps: [{ action: 'goto', url: '/demo#/todos' }, { action: 'expectVisible', selector: '#todos-view' }] });
    await add('UI second test reuses the session', 'ui', { loginAs: 'member', steps: [{ action: 'goto', url: '/demo#/todos' }, { action: 'expectText', selector: '#page-title', text: 'My todos' }] });
    await add('UI login step signs in inline', 'ui', { steps: [{ action: 'login', as: 'member' }, { action: 'expectUrl', contains: '#/todos' }] });
    await add('API as member', 'api', { url: '/demo/api/todos', as: 'member', assertions: [{ type: 'status', equals: 200 }] });
    await add('API without account is rejected', 'api', { url: '/demo/api/todos', assertions: [{ type: 'status', equals: 401 }] });
    await add('Unknown account fails clearly', 'api', { url: '/demo/api/todos', as: 'nobody', assertions: [{ type: 'status', equals: 200 }] });

    const trigger = await request(server).post(`/api/suites/${suite.body.id}/run`).set(auth(admin)).send({ environmentId: env.body.id }).expect(202);
    await runQueue.idle();
    const run = (await request(server).get(`/api/runs/${trigger.body.id}`).set(auth(admin)).expect(200)).body as { results: { case_name: string; status: string; error: string | null; request: { headers?: Record<string, string> } | null; logs: string[] }[] };
    const by = (n: string) => run.results.find((r) => r.case_name === n)!;
    for (const n of ['UI starts signed in (loginAs)', 'UI second test reuses the session', 'UI login step signs in inline', 'API as member', 'API without account is rejected']) {
      expect({ n, status: by(n).status, error: by(n).error }).toEqual({ n, status: 'passed', error: null });
    }
    expect(by('Unknown account fails clearly').error).toContain('Account "nobody" is not defined');
    // The token obtained by the API sign-in is masked in stored payloads, and the password never appears in logs.
    expect(by('API as member').request!.headers!.Authorization).toBe('Bearer ••••••');
    expect(JSON.stringify(run.results)).not.toContain('demo123');
    // The browser sign-in ran once for both loginAs tests.
    const signIns = run.results.flatMap((r) => r.logs).filter((l) => l.startsWith('✓ sign-in as member · step 5/5'));
    expect(signIns.length).toBe(2); // one shared loginAs session + one inline login step
  });
});

describe('suite default environment', () => {
  it('is used when a run names no environment, and an explicit choice still wins', async () => {
    const other = await request(server).post('/api/environments').set(auth(admin)).send({ name: 'Default env target', baseUrl }).expect(201);
    const suite = await request(server).post('/api/suites').set(auth(admin))
      .send({ name: 'Default env suite', category: 'backend', config: { environmentId: other.body.id } }).expect(201);
    const implicit = await request(server).post(`/api/suites/${suite.body.id}/run`).set(auth(admin)).send({}).expect(202);
    expect(implicit.body.environment_id).toBe(other.body.id);
    const explicit = await request(server).post(`/api/suites/${suite.body.id}/run`).set(auth(admin)).send({ environmentId: envId }).expect(202);
    expect(explicit.body.environment_id).toBe(envId);
    await runQueue.idle();
  });
});

describe('test case validation', () => {
  it('rejects invalid definitions with a readable error', async () => {
    const suite = await request(server).post('/api/suites').set(auth(admin)).send({ name: 'Validation suite', category: 'backend' }).expect(201);
    const res = await request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin))
      .send({ name: 'bad', type: 'api', definition: { method: 'FETCH', assertions: [{ type: 'status' }] } }).expect(400);
    expect(res.body.details.map((d: { path: string }) => d.path)).toEqual(expect.arrayContaining(['definition.method', 'definition.url']));
  });
});

describe('execution engine', () => {
  it('runs the sample backend suite end to end (hooks, extraction, schema, DB verification)', async () => {
    const { run } = await runAndWait('Demo API - Todos Service');
    const failures = run.results.filter((r) => r.status !== 'passed').map((r) => `${r.case_name}: ${r.error}`);
    expect(failures).toEqual([]);
    expect(run.status).toBe('passed');
    expect(run.total).toBe(11);
    expect(run.trigger).toBe('ci');
    // afterAll teardown removed the test data
    const [left] = await db().query<{ n: number }>("SELECT count(*)::int AS n FROM demo_todos WHERE title LIKE 'QA %'");
    expect(left!.n).toBe(0);
  });

  it('masks secrets in stored requests and logs', async () => {
    const { run } = await runAndWait('Demo API - Todos Service');
    const logs = await request(server).get(`/api/runs/${run.id}/logs`).set(auth(admin)).expect(200);
    const everything = JSON.stringify(run) + JSON.stringify(logs.body);
    expect(everything).not.toContain('demo123');
  });
  it('masks secrets in stored assertion results', async () => {
    const suite = await request(server).post('/api/suites').set(auth(admin)).send({ name: 'Assertion masking suite', category: 'backend', config: { autoDefects: false } }).expect(201);
    await request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin)).send({
      name: 'compares with a secret', type: 'api',
      definition: { url: '/demo/api/health', assertions: [{ type: 'jsonPath', path: 'status', op: 'equals', value: '{{demoPassword}}' }] },
    }).expect(201);
    const { run } = await runAndWait('Assertion masking suite');
    expect(run.results[0]!.status).toBe('failed');
    expect(JSON.stringify(run.results)).not.toContain('demo123');
  });

  it('records failures as de-duplicated defects with payloads, and exports reports', async () => {
    const suite = await request(server).post('/api/suites').set(auth(admin)).send({ name: 'Failing suite', category: 'integration', config: { retries: 0 } }).expect(201);
    await request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin)).send({
      name: 'Health has version', type: 'api',
      definition: { url: '/demo/api/health', assertions: [{ type: 'jsonPath', path: 'version', op: 'exists' }] },
    }).expect(201);

    const first = await runAndWait('Failing suite');
    expect(first.run.status).toBe('failed');
    await runAndWait('Failing suite');

    const defects = await request(server).get('/api/defects?q=Health has version').set(auth(admin)).expect(200);
    expect(defects.body).toHaveLength(1);
    expect(defects.body[0].occurrences).toBe(2);
    const detail = await request(server).get(`/api/defects/${defects.body[0].id}`).set(auth(admin)).expect(200);
    expect(detail.body.request.url).toContain('/demo/api/health');
    expect(detail.body.response.status).toBe(200);

    const junit = await request(server).get(`/api/runs/${first.run.id}/report.junit.xml`).set(auth(admin)).expect(200);
    expect(junit.text).toContain('<failure message="expected value to exist"');
    const html = await request(server).get(`/api/runs/${first.run.id}/report.html`).set(auth(admin)).expect(200);
    expect(html.text).toContain('Health has version');
    const json = await request(server).get(`/api/runs/${first.run.id}/report.json`).set(auth(admin)).expect(200);
    expect(json.body.results[0].status).toBe('failed');
  });

  it('retries and reports flaky tests, and supports manual results', async () => {
    const suite = await request(server).post('/api/suites').set(auth(admin)).send({ name: 'Retry suite', category: 'integration', config: { retries: 5 } }).expect(201);
    await request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin))
      .send({ name: 'Flaky', type: 'api', definition: { url: '/demo/api/flaky', assertions: [{ type: 'status', equals: 200 }] } }).expect(201);
    await request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin))
      .send({ name: 'Manual check', type: 'manual', definition: { steps: ['Look at it'] } }).expect(201);

    const { run } = await runAndWait('Retry suite');
    const flaky = run.results.find((r) => r.case_name === 'Flaky')!;
    expect(['passed', 'flaky']).toContain(flaky.status);
    expect(flaky.status === 'flaky').toBe(Number(flaky.attempts) > 1);
    const manual = run.results.find((r) => r.case_name === 'Manual check')!;
    expect(manual.status).toBe('pending');

    await request(server).patch(`/api/runs/${run.id}/results/${manual.id}`).set(auth(viewer)).send({ status: 'failed' }).expect(403);
    await request(server).patch(`/api/runs/${run.id}/results/${manual.id}`).set(auth(admin)).send({ status: 'failed', notes: 'Broken on Safari' }).expect(200);
    const after = await request(server).get(`/api/runs/${run.id}`).set(auth(admin)).expect(200);
    expect(after.body.status).toBe('failed');
    expect(after.body.pending).toBe(0);
  });

  it('marks the run as error and skips cases when a beforeAll hook fails', async () => {
    const suite = await request(server).post('/api/suites').set(auth(admin)).send({
      name: 'Broken hook suite', category: 'backend',
      hooks: { beforeAll: [{ kind: 'sql', name: 'bad seed', sql: 'SELECT * FROM table_that_does_not_exist' }], afterAll: [] },
    }).expect(201);
    await request(server).post(`/api/suites/${suite.body.id}/cases`).set(auth(admin))
      .send({ name: 'never runs', type: 'api', definition: { url: '/demo/api/health' } }).expect(201);
    const { run } = await runAndWait('Broken hook suite');
    expect(run.status).toBe('error');
    expect(run.results[0]!.status).toBe('skipped');
  });

  it('feeds the dashboard statistics', async () => {
    const res = await request(server).get('/api/stats/overview?days=7').set(auth(viewer)).expect(200);
    expect(res.body.totals.runs).toBeGreaterThan(0);
    expect(res.body.trend).toHaveLength(7);
    expect(res.body.recentRuns.length).toBeGreaterThan(0);
  });
});
