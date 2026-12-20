# QualityHub – Architecture

## 1. System overview

```mermaid
flowchart LR
  subgraph Clients
    UI[React dashboard<br/>Vite + TypeScript]
    CLI[qa CLI / CI pipelines<br/>GitHub · GitLab · Jenkins]
  end

  subgraph Server[Node.js server - Express 5 + TypeScript]
    REST[REST API /api/*<br/>zod validation · RBAC]
    WS[WebSocket hub /ws<br/>live run events]
    Q[Run queue<br/>RUN_CONCURRENCY runs at once]
    ENG[Execution engine<br/>parallel lanes · retries · hooks]
    API_R[API runner<br/>fetch + Ajv + assertions]
    DB_R[DB runner<br/>SQL + assertions]
    UI_R[UI runner<br/>Playwright: chromium/firefox/webkit<br/>desktop/tablet/mobile]
    REP[Reports<br/>JSON · HTML · PDF · JUnit]
    DEMO[Demo target app /demo<br/>system under test]
  end

  PG[(PostgreSQL<br/>or embedded PGlite)]
  FS[(Artifacts dir<br/>screenshots · videos)]
  SUT[Systems under test<br/>your APIs / web apps / DBs]

  UI -- HTTPS JSON --> REST
  UI -- live updates --> WS
  CLI -- API token --> REST
  REST --> Q --> ENG
  ENG --> API_R & DB_R & UI_R
  ENG -- events --> WS
  API_R --> SUT
  UI_R --> SUT
  DB_R --> SUT
  API_R & UI_R --> DEMO
  ENG --> PG
  REST --> PG
  UI_R --> FS
  REP --> PG & FS
```

| Layer | Technology | Responsibility |
|---|---|---|
| Dashboard | React 19, React Router 7, Recharts, Vite, TypeScript (strict) | Suites/cases CRUD, live run view, defects, environments, trends, settings |
| API | Express 5, zod 4, jsonwebtoken, bcryptjs | REST endpoints, validation, RBAC, CI trigger, report export |
| Realtime | `ws` | Broadcasts `run.updated`, `result.updated`, `log` events to authenticated dashboards |
| Engine | Native `fetch`, Ajv (JSON Schema), Playwright | Executes API, DB, UI/E2E and manual test cases |
| Storage | PostgreSQL 13+ (`pg`) **or** PGlite (Postgres compiled to WASM) | Test inventory, run history, logs, defects, secrets |
| Queue (Docker) | Redis list + pub/sub (`ioredis`) | Dispatches runs to Playwright workers, cancel signals, fans out live events to every API process |
| Worker (Docker) | `server/src/worker.ts` on the official Playwright image | Executes runs and renders PDF reports; claims runs via `runs.worker_id` |
| Artifacts | `ArtifactStore` interface (`server/src/storage`), `local` driver (`ARTIFACTS_DIR`) | Failure screenshots, videos, explicit step screenshots; S3/R2 drivers plug in behind the same interface |
| CLI | Zero-dependency Node script (`cli/qa.mjs`) | Trigger runs, wait, print failures, write JUnit, exit code gate |

### Deployment modes

* **Single process** (no `REDIS_URL`): the API process also runs the queue and the engine. Used by `npm run dev`
  and the tests.
* **Docker Compose** (`REDIS_URL` set): `frontend` (nginx) → `api` → Redis list `qh:runs:queue` → `worker` ×N.
  A worker claims a run with `UPDATE runs SET worker_id = … WHERE status = 'queued' AND worker_id IS NULL`, so
  duplicate queue entries are harmless. Workers publish `run.updated` / `result.updated` / `log` events on
  `qh:events`, and every API process relays them to its WebSocket clients. Cancels are published on
  `qh:runs:cancel`. Workers heartbeat into `qh:workers`; runs claimed by a worker with a stale heartbeat are marked
  `error` (running) or re-queued (not started).

### Source layout

```
server/src
├── index.ts            bootstrap: DB, seed, HTTP + WebSocket, graceful shutdown
├── worker.ts           Playwright worker (Docker): Redis queue lanes, PDF rendering, heartbeat, orphan recovery
├── redis.ts            Redis keys/channels and connections
├── storage/            ArtifactStore interface + local driver (S3/R2 later)
├── app.ts              Express app factory (used by tests too)
├── config.ts           typed configuration from environment variables
├── types.ts            zod schemas for every test definition, config & hook (single source of truth)
├── http.ts             HttpError, validation helper, error middleware
├── crypto.ts           AES-256-GCM secret encryption, hashing, secret masking
├── auth/               password hashing, JWT sessions, API tokens, RBAC middleware
├── db/                 driver abstraction (pg | PGlite) + idempotent schema
├── engine/
│   ├── queue.ts        run queue, cancellation, crash recovery
│   ├── executor.ts     orchestrates a run: matrix expansion, hooks, parallel lanes, retries, defects
│   ├── api-runner.ts   HTTP requests + assertions + variable extraction
│   ├── db-runner.ts    SQL verification against the database under test
│   ├── ui-runner.ts    Playwright flows, viewport presets, screenshots & video
│   ├── assertions.ts   assertion evaluation & JSON path resolution
│   ├── interpolate.ts  {{variable}} and built-in placeholders
│   └── environment.ts  resolves environment variables and decrypts secrets
├── routes/             auth, users/tokens, environments, suites/cases, runs, defects, stats, ci
├── reports/            HTML / PDF / JUnit rendering
├── demo/               bundled "TaskNest" app used by the sample suites
├── realtime.ts         WebSocket hub
└── seed.ts             bootstrap users, demo environment, 5 sample suites
web/src
├── api.ts              typed REST client
├── realtime.ts         shared WebSocket connection with auto-reconnect
├── auth.tsx            session context & role helpers
├── components/         UI kit, charts, layout, run dialog, case templates
└── pages/              Dashboard, Suites, SuiteDetail, Runs, RunDetail, Defects, Environments, Settings, Login
```

## 2. Test execution flow

```mermaid
sequenceDiagram
  participant C as Dashboard / CLI
  participant A as REST API
  participant Q as Run queue
  participant E as Executor
  participant R as Runners
  participant W as WebSocket
  C->>A: POST /api/suites/:id/run  (or /api/ci/trigger)
  A->>Q: insert run (queued) + enqueue
  A-->>C: 202 run
  Q->>E: executeRun (≤ RUN_CONCURRENCY at once)
  E->>E: load suite, env vars (decrypt secrets), expand UI matrix → result rows (queued)
  E->>R: beforeAll hooks (sequential; API hooks may extract variables)
  par N parallel lanes (suite.concurrency)
    E->>R: run case (attempt 1..retries+1)
    R-->>E: outcome (assertions, request/response, artifacts, logs)
    E->>W: result.updated / log
  end
  E->>E: failed → create or update defect (fingerprint = case + variant)
  E->>R: afterAll hooks (always - teardown)
  E->>W: run.updated (final status)
```

* **Parallelism** – two levels: up to `RUN_CONCURRENCY` runs at once, and inside a run `suite.config.concurrency` lanes
  (default `DEFAULT_TEST_CONCURRENCY`). UI cases expand into one work item per *browser × viewport*.
  One browser process per browser type is shared by a run; each test gets an isolated browser context.
* **Retries & flakiness** – a case that fails and later passes within `retries` is stored as `flaky`. The dashboard
  also flags cases with *mixed* pass/fail history in the selected window.
* **Variables** – environment variables + secrets, `baseUrl`, `runId`, built-ins (`$timestamp`, `$uuid`, `$isoDate`,
  `$randomInt`) and values extracted by hooks/cases (`extract`). Extraction is deterministic when concurrency is 1.
* **Hooks** – `beforeAll` (seed data, log in) and `afterAll` (teardown) steps of kind `sql` or `api`.
  A failing `beforeAll` marks every case `skipped` and the run `error`; `afterAll` always runs.
* **Failure evidence** – API/DB: full request & (truncated) response, every assertion result. UI: per-step log,
  console errors, full-page screenshot on failure and a video (`recordVideo: on-failure | always | off`).
* **Secrets** never leave the server in plain text: they are masked (`••••••`) in logs, stored requests/responses
  and defects before persistence or broadcast.
* **Recovery** – on start-up, runs interrupted by a restart become `error`; queued runs are re-queued.

## 3. Database schema

```mermaid
erDiagram
  users ||--o{ api_tokens : owns
  users ||--o{ suites : created
  suites ||--o{ test_cases : contains
  suites ||--o{ runs : executed_as
  environments ||--o{ environment_variables : defines
  environments ||--o{ runs : targets
  runs ||--o{ run_results : produces
  runs ||--o{ run_logs : streams
  test_cases ||--o{ run_results : "executed as"
  run_results ||--o{ defects : evidences
  test_cases ||--o{ defects : "fingerprinted by"

  users { uuid id PK
    text email UK
    text name
    text password_hash "bcrypt"
    text role "admin | qa_engineer | viewer" }
  api_tokens { uuid id PK
    text name
    text token_hash UK "sha256 - plain token shown once"
    text prefix
    uuid user_id FK
    timestamptz last_used_at }
  environments { uuid id PK
    text name UK
    text base_url
    text description }
  environment_variables { uuid id PK
    uuid environment_id FK
    text key
    text value "AES-256-GCM when is_secret"
    bool is_secret }
  suites { uuid id PK
    text name UK
    text category "frontend | backend | integration | e2e"
    jsonb config "concurrency, retries, browsers, viewports, recordVideo, autoDefects"
    jsonb hooks "beforeAll[], afterAll[]" }
  test_cases { uuid id PK
    uuid suite_id FK
    text type "api | ui | db | manual"
    jsonb definition "validated by zod per type"
    bool enabled
    int position }
  runs { uuid id PK
    uuid suite_id FK
    uuid environment_id FK
    text status "queued | running | passed | failed | cancelled | error"
    text trigger "manual | ci | webhook | schedule"
    int total
    int passed
    int failed
    int flaky
    int skipped
    int pending
    int duration_ms
    jsonb meta "commit, branch, pipeline" }
  run_results { uuid id PK
    uuid run_id FK
    uuid case_id FK
    text variant "browser · viewport"
    text status "queued | running | passed | failed | flaky | skipped | pending | error"
    int attempts
    int duration_ms
    text error
    text stack
    jsonb request
    jsonb response
    jsonb assertions
    jsonb artifacts
    jsonb logs }
  run_logs { bigserial id PK
    uuid run_id FK
    timestamptz ts
    text level
    text message }
  defects { uuid id PK
    text title
    text severity "critical | major | minor | trivial"
    text status "open | in_progress | resolved | closed | wont_fix"
    text fingerprint "sha256(case_id|variant) - de-duplication"
    int occurrences
    uuid run_id FK
    uuid result_id FK
    text stack
    jsonb request
    jsonb response
    text screenshot }
```

The DDL lives in [`server/src/db/schema.ts`](../server/src/db/schema.ts) and is applied idempotently at start-up
(`CREATE … IF NOT EXISTS`). Denormalised `suite_name` / `case_name` on runs and results keep history readable after
suites or cases are renamed or deleted.

## 4. Security model

| Concern | Implementation |
|---|---|
| Authentication | bcrypt password hashes; 12-hour HS256 JWT sessions; per-IP+email login throttling |
| CI authentication | `qht_…` API tokens - only a SHA-256 hash is stored; token shown once; acts with its owner's role; cannot mint tokens |
| Authorisation | `viewer` read-only · `qa_engineer` manage suites/cases/environments/runs/defects/own tokens · `admin` + users, all tokens, delete environments |
| Secrets at rest | AES-256-GCM with random IV and auth tag, key = SHA-256(`SECRETS_KEY`); values never returned by the API |
| Secrets in output | Masked in logs, stored payloads, defects and WebSocket events |
| Production guard | Server refuses to start with `NODE_ENV=production` and default `JWT_SECRET` / `SECRETS_KEY` |
| Input validation | Every request body and test definition validated with zod; parameterised SQL everywhere |
| Artifacts | Served only to authenticated users (`?access_token=` for `<img>`/`<video>`), path traversal blocked by `express.static` |

> **Trust boundary:** test definitions run SQL and drive browsers by design, so anyone with the `qa_engineer` role can
> execute arbitrary SQL against an environment's target database (`DB_URL`). When an environment has no `DB_URL`,
> SQL runs against the **platform database** (this powers the bundled demo). With PostgreSQL it runs as the restricted
> role `qh_test_target` (created at first use, password derived from `SECRETS_KEY`), which can only use the `demo_*`
> tables and cannot switch roles, so platform tables such as `users` stay out of reach. The embedded PGlite database
> has no such isolation: set `ALLOW_PLATFORM_DB_TARGET=false` if a PGlite instance is shared.
> Point `DB_URL` at dedicated test databases and never give an environment production credentials.
