import type { CaseType } from '../api';

/** Starter definitions shown in the test case editor. */
export const CASE_TEMPLATES: Record<CaseType, unknown> = {
  api: {
    method: 'GET',
    url: '/demo/api/health',
    headers: {},
    query: {},
    auth: { type: 'bearer', token: '{{authToken}}' },
    timeoutMs: 10000,
    assertions: [
      { type: 'status', equals: 200 },
      { type: 'latency', lessThan: 500 },
      { type: 'jsonPath', path: 'status', op: 'equals', value: 'ok' },
      { type: 'schema', schema: { type: 'object', required: ['status'] } },
    ],
    extract: [],
  },
  ui: {
    timeoutMs: 10000,
    failOnConsoleError: false,
    steps: [
      { action: 'goto', url: '/demo#/login' },
      { action: 'fill', selector: '#email', value: '{{demoEmail}}' },
      { action: 'fill', selector: '#password', value: '{{demoPassword}}' },
      { action: 'click', selector: '#login-btn' },
      { action: 'expectVisible', selector: '#todos-view' },
      { action: 'expectNoHorizontalScroll' },
    ],
  },
  db: {
    sql: 'SELECT id, title FROM demo_todos WHERE owner = $1',
    params: ['{{demoEmail}}'],
    assertions: [{ type: 'rowCount', op: 'gte', value: 0 }],
    extract: [],
  },
  repo: {
    checks: ['dependencies', 'secrets', 'code'],
    failOn: 'high',
    ignorePaths: [],
  },
  manual: {
    preconditions: 'Describe the starting state',
    steps: ['First step', 'Second step'],
    expected: 'What the tester should observe',
  },
};

export const CASE_HELP: Record<CaseType, string> = {
  api: `method: GET | POST | PUT | PATCH | DELETE · url: absolute or relative to the environment base URL
headers / query: { "name": "value" } · body: any JSON · auth: bearer {token} | basic {username,password} | apiKey {header,value}
assertions:
  { "type": "status", "equals": 200 | [200, 201] }
  { "type": "latency", "lessThan": 500 }
  { "type": "schema", "schema": { JSON Schema } }
  { "type": "header", "name": "content-type", "op": "contains", "value": "json" }
  { "type": "jsonPath", "path": "data.items[0].id", "op": "equals", "value": 1 }
ops: equals notEquals contains notContains exists notExists gt gte lt lte matches type length
extract: [{ "var": "todoId", "path": "id" }] → use later as {{todoId}} (deterministic when suite concurrency = 1)
  paths may also be "$cookie:<name>" or "$header:<name>"
as: "patient" → send the request signed in as an environment account (see Environments → Accounts)`,
  ui: `browsers / viewports: optional per-case override of the suite matrix (chromium firefox webkit · desktop tablet mobile)
steps (action + args):
  goto {url} · click {selector} · fill {selector,value} · select {selector,value} · check {selector} · hover {selector}
  press {key, selector?} · waitFor {selector, state?} · wait {ms} · screenshot {name}
  expectVisible / expectHidden {selector} · expectText {selector,text,exact?} · expectCount {selector,count}
  expectUrl {contains} · expectTitle {contains} · expectNoHorizontalScroll
  extract {selector, var, pattern?} → later steps use {{var}} (pattern = regex, first group is kept)
  login {as} → run an environment account's sign-in steps here
loginAs: "patient" → start the test already signed in (one sign-in per run and browser, session reused)
A screenshot (and video when enabled) is captured automatically when a step fails.`,
  db: `sql: query against the database under test (environment variable DB_URL, else the platform DB)
params: positional $1, $2… values (variables allowed)
assertions run against { rows, rowCount }:
  { "type": "rowCount", "op": "equals", "value": 1 }
  { "type": "jsonPath", "path": "rows.0.title", "op": "contains", "value": "QA" }`,
  repo: `Clones the environment's Git repository (Environments → Repository URL / Branch) and scans it.
The repository's code is never run: no install, build or tests.
checks:
  "dependencies"  npm audit of every package-lock.json (known vulnerable packages)
  "secrets"       committed keys, tokens, passwords, private keys and .env files
  "code"          risky patterns: SQL / shell commands built from strings, eval, XSS sinks, disabled TLS…
failOn: "low" | "medium" | "high" | "critical" → the test fails on findings at that severity or above
ignorePaths: ["docs/", "scripts/old"] → path prefixes to skip
repoUrl / branch: optional overrides of the environment's settings
Private repositories: add a secret variable GIT_TOKEN (e.g. a GitHub fine-grained token with read access to Contents).
Findings are listed in the result's Response; a failure opens a defect (suite setting "autoDefects").`,
  manual: `Manual test cases appear as "Manual" (pending) in runs; a QA engineer records Pass/Fail on the run page.`,
};

export const HOOKS_HELP = `Hooks run sequentially before/after all cases of a run.
{ "kind": "sql", "name": "Seed", "sql": "INSERT ...", "params": [] }
{ "kind": "api", "name": "Login", "method": "POST", "url": "/login", "body": {...}, "extract": [{ "var": "authToken", "path": "token" }] }
If a beforeAll hook fails, all cases are skipped and the run is marked as error. afterAll always runs (teardown).`;
