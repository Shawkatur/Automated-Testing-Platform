import { hashPassword, verifyPassword } from './auth/index.js';
import { config } from './config.js';
import { encryptSecret } from './crypto.js';
import { db, json } from './db/index.js';
import { caseDefinitionSchemas, suiteConfigSchema, suiteHooksSchema, type Role } from './types.js';

/** Create the bootstrap admin when the users table is empty. */
export async function ensureAdmin(): Promise<void> {
  const [{ n } = { n: 0 }] = await db().query<{ n: number }>('SELECT count(*)::int AS n FROM users');
  if (n > 0) return;
  const users: [string, string, Role, string][] = [[config.adminEmail, 'Admin', 'admin', config.adminPassword]];
  if (config.seedDemo) {
    users.push(['qa@qualityhub.local', 'Quinn QA', 'qa_engineer', 'qa123456'], ['viewer@qualityhub.local', 'Val Viewer', 'viewer', 'viewer123']);
  }
  for (const [email, name, role, pw] of users) {
    await db().query('INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4)', [email.toLowerCase(), name, role, await hashPassword(pw)]);
  }
  console.log(`[seed] created ${users.length} user(s); admin login: ${config.adminEmail}`);
}

/** Passwords published in the README / .env.example: an account still using one can be taken over by anyone. */
const WELL_KNOWN_LOGINS: [string, string][] = [
  ['admin@qualityhub.local', 'admin123'], ['qa@qualityhub.local', 'qa123456'], ['viewer@qualityhub.local', 'viewer123'],
];

/** Warn loudly at start-up about accounts that still use a well-known default password. */
export async function warnDefaultPasswords(): Promise<string[]> {
  const logins: [string, string][] = [...WELL_KNOWN_LOGINS, [config.adminEmail.toLowerCase(), 'admin123']];
  const weak: string[] = [];
  for (const [email, pw] of logins) {
    if (weak.includes(email)) continue;
    const [u] = await db().query<{ password_hash: string }>('SELECT password_hash FROM users WHERE lower(email) = $1', [email]);
    if (u && (await verifyPassword(pw, u.password_hash))) weak.push(email);
  }
  if (weak.length) {
    console.warn(`[security] WARNING: ${weak.join(', ')} still use the default password from the README. `
      + 'Anyone who can reach this server can sign in as them - change these passwords in Settings → Users.');
  }
  return weak;
}

type CaseSeed = { name: string; description?: string; type: 'api' | 'ui' | 'db' | 'manual' | 'repo'; definition: Record<string, unknown> };
type SuiteSeed = { name: string; description: string; category: 'frontend' | 'backend' | 'integration' | 'e2e'; config: Record<string, unknown>; hooks?: Record<string, unknown>; cases: CaseSeed[] };

const todoSchema = {
  type: 'object',
  required: ['id', 'title', 'done', 'createdAt'],
  properties: { id: { type: 'integer' }, title: { type: 'string', minLength: 1 }, done: { type: 'boolean' }, createdAt: { type: 'string' } },
};
const bearer = { type: 'bearer', token: '{{authToken}}' };
const loginSteps = [
  { action: 'goto', url: '/demo#/login' },
  { action: 'fill', selector: '#email', value: '{{demoEmail}}' },
  { action: 'fill', selector: '#password', value: '{{demoPassword}}' },
  { action: 'click', selector: '#login-btn' },
  { action: 'expectVisible', selector: '#todos-view' },
];

export const SAMPLE_SUITES: SuiteSeed[] = [
  {
    name: 'Demo API - Todos Service',
    category: 'backend',
    description: 'REST contract tests for the TaskNest demo API: auth, CRUD, JSON-schema validation, latency budgets and DB state verification. Runs sequentially so later cases can use variables extracted by earlier ones.',
    config: { concurrency: 1, retries: 0 },
    hooks: {
      beforeAll: [
        { kind: 'sql', name: 'Teardown leftovers from previous runs', sql: "DELETE FROM demo_todos WHERE title LIKE 'QA %' OR title = 'Seeded by beforeAll hook'" },
        { kind: 'sql', name: 'Seed a fixture todo', sql: 'INSERT INTO demo_todos (title, owner) VALUES ($1, $2)', params: ['Seeded by beforeAll hook', '{{demoEmail}}'] },
        { kind: 'api', name: 'Log in and capture token', method: 'POST', url: '/demo/api/login', body: { email: '{{demoEmail}}', password: '{{demoPassword}}' },
          assertions: [{ type: 'status', equals: 200 }], extract: [{ var: 'authToken', path: 'token' }] },
      ],
      afterAll: [
        { kind: 'sql', name: 'Remove test data', sql: "DELETE FROM demo_todos WHERE title LIKE 'QA %' OR title = 'Seeded by beforeAll hook'" },
      ],
    },
    cases: [
      { name: 'Health check responds within 500ms', type: 'api', definition: { method: 'GET', url: '/demo/api/health', assertions: [
        { type: 'status', equals: 200 }, { type: 'latency', lessThan: 500 }, { type: 'header', name: 'content-type', op: 'contains', value: 'application/json' },
        { type: 'jsonPath', path: 'status', op: 'equals', value: 'ok' }] } },
      { name: 'Login rejects invalid credentials', type: 'api', definition: { method: 'POST', url: '/demo/api/login', body: { email: '{{demoEmail}}', password: 'wrong-password' },
        assertions: [{ type: 'status', equals: 401 }, { type: 'jsonPath', path: 'error', op: 'contains', value: 'Invalid' }] } },
      { name: 'Todos endpoint requires authentication', type: 'api', definition: { method: 'GET', url: '/demo/api/todos', assertions: [{ type: 'status', equals: 401 }] } },
      { name: 'Create todo returns 201 and a valid resource', type: 'api', definition: { method: 'POST', url: '/demo/api/todos', auth: bearer, body: { title: 'QA created {{$timestamp}}' },
        assertions: [{ type: 'status', equals: 201 }, { type: 'schema', schema: todoSchema }, { type: 'jsonPath', path: 'done', op: 'equals', value: false }, { type: 'latency', lessThan: 1000 }],
        extract: [{ var: 'todoId', path: 'id' }] } },
      { name: 'DB: created todo is persisted for the right owner', type: 'db', definition: { sql: 'SELECT title, owner, done FROM demo_todos WHERE id = $1', params: ['{{todoId}}'],
        assertions: [{ type: 'rowCount', op: 'equals', value: 1 }, { type: 'jsonPath', path: 'rows.0.owner', op: 'equals', value: '{{demoEmail}}' },
          { type: 'jsonPath', path: 'rows.0.title', op: 'contains', value: 'QA created' }] } },
      { name: 'Get todo by id', type: 'api', definition: { method: 'GET', url: '/demo/api/todos/{{todoId}}', auth: bearer,
        assertions: [{ type: 'status', equals: 200 }, { type: 'schema', schema: todoSchema }, { type: 'jsonPath', path: 'title', op: 'contains', value: 'QA created' }] } },
      { name: 'Update todo marks it done', type: 'api', definition: { method: 'PUT', url: '/demo/api/todos/{{todoId}}', auth: bearer, body: { done: true },
        assertions: [{ type: 'status', equals: 200 }, { type: 'jsonPath', path: 'done', op: 'equals', value: true }] } },
      { name: 'Create todo validates the payload', type: 'api', definition: { method: 'POST', url: '/demo/api/todos', auth: bearer, body: { title: '   ' },
        assertions: [{ type: 'status', equals: 400 }, { type: 'jsonPath', path: 'error', op: 'equals', value: 'Title is required' }] } },
      { name: 'List todos matches the collection schema', type: 'api', definition: { method: 'GET', url: '/demo/api/todos', auth: bearer, assertions: [
        { type: 'status', equals: 200 },
        { type: 'schema', schema: { type: 'object', required: ['items', 'total'], properties: { items: { type: 'array', items: todoSchema }, total: { type: 'integer', minimum: 0 } } } },
        { type: 'jsonPath', path: 'total', op: 'gte', value: 2 }] } },
      { name: 'Delete todo returns 204', type: 'api', definition: { method: 'DELETE', url: '/demo/api/todos/{{todoId}}', auth: bearer, assertions: [{ type: 'status', equals: 204 }] } },
      { name: 'Deleted todo is gone (404)', type: 'api', definition: { method: 'GET', url: '/demo/api/todos/{{todoId}}', auth: bearer, assertions: [{ type: 'status', equals: 404 }] } },
    ],
  },
  {
    name: 'Demo Integration - Data & Resilience',
    category: 'integration',
    description: 'Database integrity checks with seed/teardown hooks, plus resilience checks against an intentionally flaky endpoint (retries enabled, so you will see flaky results).',
    config: { concurrency: 4, retries: 2 },
    hooks: {
      beforeAll: [{ kind: 'sql', name: 'Seed integrity fixture', sql: "INSERT INTO demo_todos (title, owner) VALUES ('Integrity fixture', 'qa-fixture@example.com')" }],
      afterAll: [{ kind: 'sql', name: 'Teardown integrity fixture', sql: "DELETE FROM demo_todos WHERE owner = 'qa-fixture@example.com'" }],
    },
    cases: [
      { name: 'DB: seeded fixture row exists exactly once', type: 'db', definition: { sql: "SELECT * FROM demo_todos WHERE owner = 'qa-fixture@example.com'",
        assertions: [{ type: 'rowCount', op: 'equals', value: 1 }, { type: 'jsonPath', path: 'rows.0.done', op: 'equals', value: false }] } },
      { name: 'DB: no todos with blank titles', type: 'db', definition: { sql: "SELECT id FROM demo_todos WHERE trim(title) = ''", assertions: [{ type: 'rowCount', op: 'equals', value: 0 }] } },
      { name: 'DB: every todo has an owner', type: 'db', definition: { sql: "SELECT count(*)::int AS missing FROM demo_todos WHERE owner IS NULL OR owner = ''",
        assertions: [{ type: 'jsonPath', path: 'rows.0.missing', op: 'equals', value: 0 }] } },
      { name: 'Upstream dependency eventually responds (flaky endpoint)', type: 'api', description: 'Fails ~40% of the time; retries make it pass and it is reported as flaky.',
        definition: { method: 'GET', url: '/demo/api/flaky', assertions: [{ type: 'status', equals: 200 }] } },
      { name: 'Report endpoint stays within 1s SLA', type: 'api', definition: { method: 'GET', url: '/demo/api/slow', query: { ms: '150' },
        assertions: [{ type: 'status', equals: 200 }, { type: 'latency', lessThan: 1000 }, { type: 'jsonPath', path: 'delayedMs', op: 'equals', value: 150 }] } },
    ],
  },
  {
    name: 'Demo Web App - E2E Flows',
    category: 'e2e',
    description: 'End-to-end user journeys through the TaskNest demo UI (login, form submission, navigation) on desktop and mobile viewports.',
    config: { concurrency: 4, retries: 1, browsers: ['chromium'], viewports: ['desktop', 'mobile'] },
    hooks: {
      afterAll: [{ kind: 'sql', name: 'Remove todos created by the E2E flows', sql: "DELETE FROM demo_todos WHERE title LIKE 'QA e2e %'" }],
    },
    cases: [
      { name: 'User can log in and sees their todos', type: 'ui', definition: { steps: [...loginSteps,
        { action: 'expectText', selector: '#page-title', text: 'My todos' }, { action: 'expectUrl', contains: '#/todos' }] } },
      { name: 'Invalid login shows an error message', type: 'ui', definition: { steps: [
        { action: 'goto', url: '/demo#/login' }, { action: 'fill', selector: '#email', value: '{{demoEmail}}' },
        { action: 'fill', selector: '#password', value: 'not-the-password' }, { action: 'click', selector: '#login-btn' },
        { action: 'expectText', selector: '#login-error', text: 'Invalid email or password' }, { action: 'expectVisible', selector: '#login-view' }] } },
      { name: 'User can add a todo through the form', type: 'ui', definition: { steps: [...loginSteps,
        { action: 'fill', selector: '#new-todo', value: 'QA e2e {{$timestamp}}' }, { action: 'click', selector: '#add-todo' },
        { action: 'expectText', selector: '#todo-list', text: 'QA e2e' }, { action: 'expectText', selector: '#new-todo', text: '' }] } },
      { name: 'Empty todo submission is rejected', type: 'ui', definition: { steps: [...loginSteps,
        { action: 'click', selector: '#add-todo' }, { action: 'expectText', selector: '#todo-error', text: 'Title is required' }] } },
      { name: 'Desktop navigation reaches the profile page', type: 'ui', definition: { viewports: ['desktop'], steps: [...loginSteps,
        { action: 'click', selector: '[data-nav="profile"]' }, { action: 'expectUrl', contains: '#/profile' },
        { action: 'expectText', selector: '#profile-email', text: '{{demoEmail}}', exact: true }] } },
      { name: 'Mobile hamburger menu navigates to profile', type: 'ui', definition: { viewports: ['mobile'], steps: [...loginSteps,
        { action: 'expectHidden', selector: '#nav-menu' }, { action: 'click', selector: '#menu-toggle' }, { action: 'expectVisible', selector: '#nav-menu' },
        { action: 'click', selector: '[data-nav="profile"]' }, { action: 'expectUrl', contains: '#/profile' }] } },
      { name: 'Log out returns to the sign-in page', type: 'ui', definition: { viewports: ['desktop'], steps: [...loginSteps,
        { action: 'click', selector: '#logout' }, { action: 'expectVisible', selector: '#login-form' }, { action: 'expectHidden', selector: '#app-header' }] } },
      { name: 'Exploratory: keyboard-only sign-in', type: 'manual', definition: {
        preconditions: 'Open {{baseUrl}}/demo in a desktop browser. Do not use the mouse.',
        steps: ['Press Tab until the Email field is focused', 'Type the demo email, Tab, type the password', 'Press Enter', 'Tab through the navigation links'],
        expected: 'Focus order is logical, focus outline is always visible, and the todo page loads after Enter.' } },
    ],
  },
  {
    name: 'Demo UI - Responsive Layout',
    category: 'frontend',
    description: 'UI component and responsive checks across desktop, tablet and mobile viewports.',
    config: { concurrency: 6, retries: 0, browsers: ['chromium'], viewports: ['desktop', 'tablet', 'mobile'] },
    cases: [
      { name: 'Sign-in page renders without horizontal overflow', type: 'ui', definition: { steps: [
        { action: 'goto', url: '/demo#/login' }, { action: 'expectVisible', selector: '#login-form' }, { action: 'expectTitle', contains: 'TaskNest' },
        { action: 'expectNoHorizontalScroll' }, { action: 'screenshot', name: 'sign-in' }] } },
      { name: 'Form controls are present and labelled', type: 'ui', definition: { steps: [
        { action: 'goto', url: '/demo#/login' }, { action: 'expectCount', selector: 'label[for]', count: 2 },
        { action: 'expectVisible', selector: '#email' }, { action: 'expectVisible', selector: '#password' }, { action: 'expectText', selector: '#login-btn', text: 'Sign in', exact: true }] } },
      { name: 'Todo dashboard has no horizontal overflow', type: 'ui', definition: { steps: [...loginSteps, { action: 'expectNoHorizontalScroll' }] } },
      { name: 'Phones show the hamburger menu', type: 'ui', definition: { viewports: ['mobile'], steps: [...loginSteps, { action: 'expectVisible', selector: '#menu-toggle' }] } },
      { name: 'Desktop shows inline navigation', type: 'ui', definition: { viewports: ['desktop'], steps: [...loginSteps,
        { action: 'expectHidden', selector: '#menu-toggle' }, { action: 'expectVisible', selector: '[data-nav="profile"]' }] } },
    ],
  },
  {
    name: 'Demo - Failure Showcase',
    category: 'integration',
    description: 'Intentionally failing checks that demonstrate defect logging, stack traces, request/response capture, failure screenshots and video recordings.',
    config: { concurrency: 3, retries: 0, browsers: ['chromium'], viewports: ['desktop'], recordVideo: 'on-failure' },
    cases: [
      { name: 'Report endpoint meets a 300ms latency budget', type: 'api', description: 'Fails on purpose: the endpoint takes ~700ms.',
        definition: { method: 'GET', url: '/demo/api/slow', query: { ms: '700' }, assertions: [{ type: 'status', equals: 200 }, { type: 'latency', lessThan: 300 }] } },
      { name: 'Health payload exposes a version field', type: 'api', description: 'Fails on purpose: contract drift - the API does not return "version".',
        definition: { method: 'GET', url: '/demo/api/health', assertions: [{ type: 'status', equals: 200 },
          { type: 'schema', schema: { type: 'object', required: ['status', 'version'], properties: { version: { type: 'string' } } } }] } },
      { name: 'Checkout button is visible on the todo page', type: 'ui', description: 'Fails on purpose: there is no checkout button - captures screenshot + video.',
        definition: { timeoutMs: 3000, steps: [...loginSteps, { action: 'expectVisible', selector: '#checkout' }] } },
    ],
  },
  {
    name: 'Repository audit',
    category: 'integration',
    description: 'Clones the Git repository set on the environment (Environments → Repository URL) and scans it for vulnerable npm dependencies, committed credentials and risky code patterns. The repository\'s code is never executed. Private repositories: add a secret variable GIT_TOKEN.',
    config: { concurrency: 1, retries: 0 },
    cases: [
      { name: 'Repository security audit', type: 'repo', description: 'Fails on findings of severity "high" or above.',
        definition: { checks: ['dependencies', 'secrets', 'code'], failOn: 'high', ignorePaths: [] } },
    ],
  },
];

/** Seed the demo environment and sample suites (only when no suites exist yet). */
export async function seedDemo(): Promise<void> {
  if (!config.seedDemo) return;
  const [{ n } = { n: 0 }] = await db().query<{ n: number }>('SELECT count(*)::int AS n FROM suites');
  if (n > 0) return;

  const [env] = await db().query<{ id: string }>(
    `INSERT INTO environments (name, base_url, description) VALUES ('Local Demo', $1, 'The bundled TaskNest demo app served by this platform at /demo')
     ON CONFLICT (name) DO UPDATE SET base_url = EXCLUDED.base_url RETURNING id`, [config.demoBaseUrl],
  );
  await db().query('DELETE FROM environment_variables WHERE environment_id = $1', [env!.id]);
  await db().query(
    `INSERT INTO environment_variables (environment_id, key, value, is_secret) VALUES ($1, 'demoEmail', 'demo@example.com', false), ($1, 'demoPassword', $2, true)`,
    [env!.id, encryptSecret('demo123')],
  );

  const [admin] = await db().query<{ id: string }>("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1");
  for (const s of SAMPLE_SUITES) {
    const [suite] = await db().query<{ id: string }>(
      'INSERT INTO suites (name, description, category, config, hooks, created_by) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6) RETURNING id',
      [s.name, s.description, s.category, json(suiteConfigSchema.parse(s.config)), json(suiteHooksSchema.parse(s.hooks ?? {})), admin?.id ?? null],
    );
    for (const [i, c] of s.cases.entries()) {
      await db().query(
        'INSERT INTO test_cases (suite_id, name, description, type, definition, position) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [suite!.id, c.name, c.description ?? '', c.type, json(caseDefinitionSchemas[c.type].parse(c.definition)), i],
      );
    }
  }
  console.log(`[seed] created "Local Demo" environment and ${SAMPLE_SUITES.length} sample suites`);
}
