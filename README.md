# QualityHub

A web-based **software quality testing & management platform**. QualityHub runs automated and manual tests across
the backend (REST APIs, databases) and the frontend (UI components, end-to-end flows, responsive layouts). It streams
runs live and turns failures into defects with full evidence. It also tracks quality trends over time.

| | |
|---|---|
| **Test suite management** | Suites categorised as *Frontend · Backend · Integration · E2E*; ordered, toggleable test cases; per-suite parallelism, retries, browser × viewport matrix, video policy |
| **Backend testing** | GET/POST/PUT/PATCH/DELETE with headers, query, JSON bodies, bearer/basic/API-key auth · assertions on status, **JSON Schema**, **latency**, headers, JSON paths · variable extraction & chaining · **DB state verification** · **seed/teardown hooks** (SQL or API) |
| **Frontend testing** | Playwright-driven UI/E2E flows (login, forms, navigation…) on **Chromium, Firefox, WebKit** × **desktop / tablet / mobile** · responsive checks (`expectNoHorizontalScroll`) · **screenshot + video on failure** |
| **Manual testing** | Manual test cases with preconditions/steps/expected result; testers record Pass/Fail + notes on the run |
| **Reporting** | Real-time logs & results over WebSockets · trend charts (pass rate, outcomes, duration) · flaky & slowest tests · defects with stack traces, request/response payloads, screenshots · export **JSON, HTML, PDF, JUnit** |
| **CI/CD** | `qa` CLI and webhook endpoint for GitHub Actions, GitLab CI and Jenkins. Results gate the build through exit codes, and the CLI writes JUnit XML |
| **Security** | RBAC (**Admin · QA Engineer · Viewer**) · bcrypt + JWT · hashed API tokens · **AES-256-GCM encrypted secrets**, masked in all output |
| **Performance** | Parallel runs *and* parallel test lanes within a run; shared browser processes with isolated contexts |

Architecture, execution flow, database schema and security model: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## Quick start (local, no Docker)

Requirements: **Node.js ≥ 22** (developed on 24).

```bash
npm install
npm run browsers:install        # Playwright browsers (Chromium, Firefox, WebKit); `npx playwright install chromium` is enough for the samples
cp .env.example .env            # optional - sensible defaults are built in
npm run dev                     # API + WebSocket on :4000, dashboard (Vite) on :5173
```

Open **http://localhost:5173** and sign in:

| Role | Email | Password |
|---|---|---|
| Admin | `admin@qualityhub.local` | `admin123` (from `ADMIN_EMAIL` / `ADMIN_PASSWORD`) |
| QA Engineer | `qa@qualityhub.local` | `qa123456` |
| Viewer | `viewer@qualityhub.local` | `viewer123` |

These passwords are public: change them (Settings → Users) on any instance other people can reach. The server logs a
`[security] WARNING` at start-up while an account still uses one.

No database setup is needed: without `DATABASE_URL`, QualityHub uses **PGlite**, an embedded real-PostgreSQL
engine (WASM) persisted to `server/data/pglite`. Set `DATABASE_URL` to use an external PostgreSQL ≥ 13 instead.

**Production build (single process):** `npm run build && npm start`. The server then serves the built dashboard at
http://localhost:4000.

## Docker (full stack)

```bash
cp .env.example .env
# generate the two secrets (any long random strings) and set a real POSTGRES_PASSWORD (also inside DATABASE_URL):
node -e "console.log('JWT_SECRET=' + crypto.randomBytes(32).toString('hex') + '\nSECRETS_KEY=' + crypto.randomBytes(32).toString('hex'))"
#   → paste them into .env, replacing the change-me values
docker compose up --build
```

Open **http://localhost:8080** (`FRONTEND_PORT`). `docker-compose.yml` starts five services:

| Service | Image | Role |
|---|---|---|
| `frontend` | `nginx` (Dockerfile target `web`) | Serves the built dashboard; proxies `/api`, `/ws`, `/artifacts`, `/demo` to `API_INTERNAL_URL`. The only port published to the host |
| `api` | `node:24-bookworm-slim` (target `api`) | REST API, WebSocket hub, schema + seeding. No browsers |
| `worker` | `mcr.microsoft.com/playwright:v1.66.1-noble` (target `worker`) | Pulls runs from Redis and executes them (API, DB and browser tests); renders PDF reports. `shm_size: 2gb` + `init: true` |
| `postgres` | `postgres:17-alpine` | Platform database (`pgdata` volume) |
| `redis` | `redis:7-alpine` | Run queue, cancel signals and live-event fan-out (`redisdata` volume, AOF) |

* All ports, secrets and connection strings live in `.env`. Containers talk to each other by service name; there are
  no `localhost` URLs between containers. The seeded **Local Demo** environment points at `API_INTERNAL_URL`, because
  the worker's browsers open it from inside the compose network.
* Failure screenshots and videos go to the `artifacts` volume through the `ArtifactStore` interface
  (`server/src/storage`). The API serves them at `/artifacts/<key>`, so an S3 / Cloudflare R2 driver can replace
  the `local` driver (`ARTIFACT_STORAGE`) without changing stored results.
* The worker's Playwright image tag must equal the `playwright` version in `server/package.json`. When you upgrade
  Playwright, update `PLAYWRIGHT_VERSION` in the `Dockerfile`; the build fails if the two drift apart.
* Need more browser capacity? Run `docker compose up -d --scale worker=3`. Runs left by a worker that dies are marked
  `error` by the next healthy worker.
* The API and the worker run with `NODE_ENV=production` and **refuse to start with the default secrets**.

Outside Docker, leave `DATABASE_URL` and `REDIS_URL` empty: the server then uses PGlite and executes runs in-process,
just as in the quick start. To run a separate worker locally, set both and start `npm run dev:worker -w server`.

## Sample suites (seeded on first start)

The platform ships with a small demo app called **TaskNest**, served at `/demo`. It has a login page, a todo list,
responsive navigation and a REST API. The sample suites test it, so the platform works end to end with no setup.
They run against the seeded **Local Demo** environment, which holds `demoEmail` and an encrypted `demoPassword`
secret.

| Suite | Category | Demonstrates |
|---|---|---|
| Demo API - Todos Service | Backend | 11 cases: auth, CRUD, JSON-schema validation, latency, 4xx contracts, `beforeAll` login + token extraction, SQL seed/teardown, **API → DB state verification** |
| Demo Integration - Data & Resilience | Integration | DB integrity checks with fixtures; an intentionally **flaky** endpoint with retries (reported as *flaky*) |
| Demo Web App - E2E Flows | E2E | Login, invalid login, form submission and validation, desktop navigation, mobile hamburger menu, logout, all on desktop and mobile viewports, plus one **manual** test case |
| Demo UI - Responsive Layout | Frontend | Overflow checks, labelled form controls, viewport-specific navigation, on desktop, tablet and mobile |
| Demo - Failure Showcase | Integration | **Fails on purpose**: latency budget breach, contract drift (schema), missing UI element. Shows auto-logged defects, stack traces, payloads, screenshots and video |
| Repository audit | Integration | Scans the Git repository set on the environment (see *Repository audit* below). Fails until a repository is configured |

Run a suite from **Test suites → Run**, or run them all from a terminal:

```bash
# create a token in Settings → API tokens first
QA_API_TOKEN=qht_... node cli/qa.mjs run -c backend -c integration -c e2e -c frontend --junit qa-results.xml
```

## Writing tests

Test cases are typed JSON definitions, validated server-side. The editor includes templates and a reference for each type.
Strings support `{{variables}}`: environment variables and secrets, `baseUrl`, extracted values, and the built-ins
`{{$timestamp}}`, `{{$uuid}}`, `{{$isoDate}}` and `{{$randomInt}}`.

<details><summary><b>API test</b></summary>

```json
{
  "method": "POST",
  "url": "/demo/api/todos",
  "auth": { "type": "bearer", "token": "{{authToken}}" },
  "body": { "title": "QA created {{$timestamp}}" },
  "assertions": [
    { "type": "status", "equals": 201 },
    { "type": "latency", "lessThan": 1000 },
    { "type": "schema", "schema": { "type": "object", "required": ["id", "title"] } },
    { "type": "jsonPath", "path": "done", "op": "equals", "value": false }
  ],
  "extract": [{ "var": "todoId", "path": "id" }]
}
```
Operators: `equals notEquals contains notContains exists notExists gt gte lt lte matches type length`.
</details>

<details><summary><b>Database verification</b></summary>

```json
{
  "sql": "SELECT title, owner FROM demo_todos WHERE id = $1",
  "params": ["{{todoId}}"],
  "assertions": [
    { "type": "rowCount", "op": "equals", "value": 1 },
    { "type": "jsonPath", "path": "rows.0.owner", "op": "equals", "value": "{{demoEmail}}" }
  ]
}
```
The query targets the environment's `DB_URL` variable (PostgreSQL). When that variable is missing, it targets the
platform database: with PostgreSQL as the restricted role `qh_test_target`, which can only use the demo app's
`demo_*` tables. See `ALLOW_PLATFORM_DB_TARGET` below.
</details>

<details><summary><b>UI / E2E flow</b></summary>

```json
{
  "viewports": ["desktop", "mobile"],
  "steps": [
    { "action": "goto", "url": "/demo#/login" },
    { "action": "fill", "selector": "#email", "value": "{{demoEmail}}" },
    { "action": "fill", "selector": "#password", "value": "{{demoPassword}}" },
    { "action": "click", "selector": "#login-btn" },
    { "action": "expectText", "selector": "#page-title", "text": "My todos" },
    { "action": "expectNoHorizontalScroll" }
  ]
}
```
Actions: `goto click fill select check hover press waitFor wait screenshot expectVisible expectHidden expectText
expectCount expectUrl expectTitle expectNoHorizontalScroll extract login`.

`extract` reads text from the page into a variable for later steps, for example a one-time code shown on screen:
`{ "action": "extract", "selector": "main", "var": "otp", "pattern": "your code is:\\s*(\\d{6})" }` followed by
`{ "action": "fill", "selector": "#otp", "value": "{{otp}}" }`.
</details>

<details><summary><b>Accounts: several sign-ins (patient, doctor, admin, …)</b></summary>

Apps often have more than one kind of user. Define each one once, under **Environments → Edit → Accounts**:

* **Fields**, such as `email` and `password`. Tick *Secret* for passwords. They are stored as environment variables
  `<account>.<field>` (for example `patient.password`), encrypted when secret and masked in all output. Values may use
  built-ins, such as `qa-{{$uuid}}@example.com` for a fresh address on every run.
* **Browser sign-in steps**: ordinary UI steps that use `{{account.email}}` and `{{account.password}}`, plus
  `extract` for codes shown on the page. End them by waiting for something only a signed-in user sees.
* **API sign-in request** (optional): a request whose `extract` captures a token
  (`"path": "accessToken"`), a session cookie (`"path": "$cookie:sid"`) or a header (`"path": "$header:x-auth"`).
  The captured value is available as `{{account.<var>}}`.
* **Headers for API tests** (optional), e.g. `{ "Authorization": "Bearer {{account.token}}" }`.

Use them in tests:

```json
{ "loginAs": "doctor", "steps": [{ "action": "goto", "url": "/doctor/dashboard" }, { "action": "expectText", "selector": "h1", "text": "Shared Records" }] }
{ "steps": [{ "action": "login", "as": "patient" }, { "action": "click", "selector": "text=Sign out" }] }
{ "method": "GET", "url": "/api/reports", "as": "patient", "assertions": [{ "type": "status", "equals": 200 }] }
```

`loginAs` and API `as` sign each account in **once per run**: once per browser for UI tests, then the session is
reused. Many sites rate-limit sign-ins, so a failed sign-in is not retried within the run, and every test that needs
the account reports it. The `login` step always signs in fresh, inside the test. Use it to test the sign-in flow
itself. Hooks accept `"as"` too, and tests can read account values directly, e.g. `{{patient.email}}`.
</details>

<details><summary><b>Suite hooks (seed / teardown)</b></summary>

```json
{
  "beforeAll": [
    { "kind": "sql", "name": "Seed", "sql": "INSERT INTO demo_todos (title, owner) VALUES ($1, $2)", "params": ["Fixture", "{{demoEmail}}"] },
    { "kind": "api", "name": "Login", "method": "POST", "url": "/demo/api/login",
      "body": { "email": "{{demoEmail}}", "password": "{{demoPassword}}" }, "extract": [{ "var": "authToken", "path": "token" }] }
  ],
  "afterAll": [{ "kind": "sql", "name": "Teardown", "sql": "DELETE FROM demo_todos WHERE title = 'Fixture'" }]
}
```
</details>

<details><summary><b>Repository audit (scan a GitHub repository)</b></summary>

Set **Repository URL** (and optionally **Branch**) on an environment, e.g. `https://github.com/owner/repo`. For a
private repository, add a **secret** variable `GIT_TOKEN` (GitHub: a fine-grained token with read-only access to
*Contents* of that repository). Then add a test case of type **Repo audit**:

```json
{ "checks": ["dependencies", "secrets", "code"], "failOn": "high", "ignorePaths": ["docs/"] }
```

The runner shallow-clones the repository and checks:

- **dependencies**: `npm audit` of every `package-lock.json` (known-vulnerable packages). Other ecosystems are reported as skipped.
- **secrets**: committed keys and tokens (AWS, GitHub, Stripe, Slack, Google, OpenAI/Anthropic…), private keys,
  database URLs with passwords, hard-coded passwords, and committed `.env` files. Values are masked in the results.
- **code**: risky patterns such as SQL or shell commands built from strings, `eval`, XSS sinks and disabled TLS checks.

The test fails when a finding has the `failOn` severity or above. All findings are listed in the result's
*Response*, and failures open defects like any other test. **The repository's code is never executed**: nothing is
installed, built or run, because the runner has access to the platform database and secrets. The checks are pattern
based, so expect some false positives and treat them as review pointers, not a full security review.
</details>

## CI/CD integration

* **CLI** (zero dependencies): `node cli/qa.mjs run --suite "<name|id>" --category e2e --env Staging --junit out.xml`.
  It waits for completion and prints failures. It exits with **0** when everything passed, **1** when a run failed,
  **2** on a usage or connection error and **3** on a timeout. It reads `QA_SERVER_URL` and `QA_API_TOKEN`, and attaches
  the commit, branch and pipeline ID from GitHub, GitLab or Jenkins automatically.
* **Webhook**: `POST /api/ci/trigger` with `Authorization: Bearer qht_…`. See [docs/ci/webhook.md](docs/ci/webhook.md).
* **Examples**: [GitHub Actions](.github/workflows/qualityhub.yml) (this repo's own CI plus an optional quality gate),
  [GitLab CI](docs/ci/gitlab-ci.yml) and [Jenkins](docs/ci/Jenkinsfile).

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4000` | HTTP/WebSocket port |
| `PUBLIC_URL` | `http://localhost:$PORT` | External URL; used as the demo environment's base URL |
| `DATABASE_URL` | *(empty → PGlite)* | PostgreSQL connection string |
| `PGLITE_DIR` | `./data/pglite` | PGlite data directory (relative to `server/`) |
| `JWT_SECRET` | dev value | Signs session tokens. **Required in production** |
| `SECRETS_KEY` | dev value | Key material for AES-256-GCM secret encryption. **Required in production**; rotating it invalidates stored secrets |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@qualityhub.local` / `admin123` | Bootstrap admin, created when no users exist |
| `RUN_CONCURRENCY` | `2` | Runs executing simultaneously |
| `DEFAULT_TEST_CONCURRENCY` | `4` | Parallel test lanes per run (suites may override) |
| `ARTIFACTS_DIR` | `./data/artifacts` | Screenshots and videos |
| `SEED_DEMO` | `true` | Seed demo users, the environment and the sample suites on first start |
| `ALLOW_PLATFORM_DB_TARGET` | `true` | Lets DB tests and hooks run on the platform DB when an environment has no `DB_URL`. With PostgreSQL they connect as the restricted role `qh_test_target` (only `demo_*` tables). With the embedded PGlite database (local development) they have full rights, so **set `false` for any shared PGlite instance** |

## Development

```bash
npm run dev          # server (tsx watch) + dashboard (Vite, proxies /api, /ws, /artifacts, /demo)
npm run lint         # ESLint (typescript-eslint strict + react-hooks)
npm run typecheck    # tsc --noEmit for server and web (strict, noUncheckedIndexedAccess)
npm test             # Vitest + Supertest: unit tests and integration tests against an in-memory PGlite and the real engine
npm run build        # tsc (server/dist) + vite (web/dist)
```

### REST API summary

All endpoints except `POST /api/auth/login` need `Authorization: Bearer <session JWT | API token>`.

```
POST   /api/auth/login · GET /api/auth/me · POST /api/auth/password
GET    /api/stats/overview?days=30
GET    /api/suites[?category=] · POST /api/suites · GET|PUT|DELETE /api/suites/:id · POST /api/suites/:id/run
POST   /api/suites/:id/cases · PUT /api/suites/:id/cases/order · PUT|PATCH|DELETE /api/cases/:id · GET /api/cases/:id/history
GET    /api/runs[?suiteId=&status=] · GET|DELETE /api/runs/:id · GET /api/runs/:id/logs
POST   /api/runs/:id/cancel · POST /api/runs/:id/rerun · PATCH /api/runs/:id/results/:resultId   (manual result)
GET    /api/runs/:id/report.{json,html,pdf,junit.xml}
GET    /api/defects[?status=&severity=&q=] · POST /api/defects · GET|PATCH|DELETE /api/defects/:id
GET    /api/environments · POST · GET|PUT|DELETE /api/environments/:id
GET    /api/users · POST · PATCH|DELETE /api/users/:id               (admin)
GET    /api/tokens · POST · DELETE /api/tokens/:id
POST   /api/ci/trigger · GET /api/ci/runs/:id
WS     /ws?access_token=…   events: run.updated · result.updated · log
```

## Limitations

* Without `REDIS_URL` the run queue is in-process: run a single server instance. With Redis (the Docker setup) runs
  execute in separately scalable Playwright workers.
* Only the `local` artifact driver exists. Workers on different hosts need a shared volume or an S3/R2 driver.
* Database checks support PostgreSQL targets.
