/**
 * Database schema. Idempotent: executed on every start-up.
 * Works on PostgreSQL >= 13 and on PGlite (embedded Postgres).
 */
export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'qa_engineer', 'viewer')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  prefix       text NOT NULL,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE TABLE IF NOT EXISTS environments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  base_url    text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Secret values are stored AES-256-GCM encrypted (see src/crypto.ts)
CREATE TABLE IF NOT EXISTS environment_variables (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment_id uuid NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  key            text NOT NULL,
  value          text NOT NULL,
  is_secret      boolean NOT NULL DEFAULT false,
  UNIQUE (environment_id, key)
);

CREATE TABLE IF NOT EXISTS suites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  category    text NOT NULL CHECK (category IN ('frontend', 'backend', 'integration', 'e2e')),
  config      jsonb NOT NULL DEFAULT '{}'::jsonb,
  hooks       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS test_cases (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  suite_id    uuid NOT NULL REFERENCES suites(id) ON DELETE CASCADE,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  type        text NOT NULL CHECK (type IN ('api', 'ui', 'db', 'manual')),
  definition  jsonb NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  position    integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS test_cases_suite_idx ON test_cases (suite_id, position);

CREATE TABLE IF NOT EXISTS runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  suite_id         uuid REFERENCES suites(id) ON DELETE CASCADE,
  suite_name       text NOT NULL,
  category         text NOT NULL,
  environment_id   uuid REFERENCES environments(id) ON DELETE SET NULL,
  environment_name text NOT NULL DEFAULT '',
  status           text NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'failed', 'cancelled', 'error')),
  trigger          text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual', 'ci', 'webhook', 'schedule')),
  triggered_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  total            integer NOT NULL DEFAULT 0,
  passed           integer NOT NULL DEFAULT 0,
  failed           integer NOT NULL DEFAULT 0,
  flaky            integer NOT NULL DEFAULT 0,
  skipped          integer NOT NULL DEFAULT 0,
  pending          integer NOT NULL DEFAULT 0,
  duration_ms      integer,
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz
);
CREATE INDEX IF NOT EXISTS runs_created_idx ON runs (created_at DESC);
CREATE INDEX IF NOT EXISTS runs_suite_idx ON runs (suite_id, created_at DESC);

CREATE TABLE IF NOT EXISTS run_results (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  case_id     uuid REFERENCES test_cases(id) ON DELETE SET NULL,
  case_name   text NOT NULL,
  case_type   text NOT NULL,
  variant     text NOT NULL DEFAULT '',
  position    integer NOT NULL DEFAULT 0,
  status      text NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'failed', 'flaky', 'skipped', 'pending', 'error')),
  attempts    integer NOT NULL DEFAULT 0,
  duration_ms integer,
  error       text,
  stack       text,
  request     jsonb,
  response    jsonb,
  assertions  jsonb NOT NULL DEFAULT '[]'::jsonb,
  artifacts   jsonb NOT NULL DEFAULT '[]'::jsonb,
  logs        jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes       text,
  started_at  timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS run_results_run_idx ON run_results (run_id, position);
CREATE INDEX IF NOT EXISTS run_results_case_idx ON run_results (case_id);

CREATE TABLE IF NOT EXISTS run_logs (
  id        bigserial PRIMARY KEY,
  run_id    uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts        timestamptz NOT NULL DEFAULT now(),
  level     text NOT NULL,
  message   text NOT NULL
);
CREATE INDEX IF NOT EXISTS run_logs_run_idx ON run_logs (run_id, id);

CREATE TABLE IF NOT EXISTS defects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL,
  description text NOT NULL DEFAULT '',
  severity    text NOT NULL DEFAULT 'major' CHECK (severity IN ('critical', 'major', 'minor', 'trivial')),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed', 'wont_fix')),
  fingerprint text,
  occurrences integer NOT NULL DEFAULT 1,
  suite_id    uuid REFERENCES suites(id) ON DELETE SET NULL,
  case_id     uuid REFERENCES test_cases(id) ON DELETE SET NULL,
  run_id      uuid REFERENCES runs(id) ON DELETE SET NULL,
  result_id   uuid REFERENCES run_results(id) ON DELETE SET NULL,
  stack       text,
  request     jsonb,
  response    jsonb,
  screenshot  text,
  assignee    text,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS defects_fingerprint_idx ON defects (fingerprint);

-- Worker that claimed a run (Redis/worker mode); used to recover runs of workers that died
ALTER TABLE runs ADD COLUMN IF NOT EXISTS worker_id text;
-- Named sign-ins (patient, doctor, admin, ...) per environment; their credentials are environment_variables "<name>.<field>"
ALTER TABLE environments ADD COLUMN IF NOT EXISTS accounts jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Repository audits: the environment's Git repository (credentials: secret variable GIT_TOKEN)
ALTER TABLE environments ADD COLUMN IF NOT EXISTS repo_url text NOT NULL DEFAULT '';
ALTER TABLE environments ADD COLUMN IF NOT EXISTS repo_branch text NOT NULL DEFAULT '';
-- Allow the "repo" test case type (re-created only when the allowed list differs)
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'test_cases_type_check' AND pg_get_constraintdef(oid) LIKE '%repo%') THEN
    ALTER TABLE test_cases DROP CONSTRAINT IF EXISTS test_cases_type_check;
    ALTER TABLE test_cases ADD CONSTRAINT test_cases_type_check CHECK (type IN ('api', 'ui', 'db', 'manual', 'repo'));
  END IF;
END $do$;

-- Backing table of the built-in demo target application (/demo)
CREATE TABLE IF NOT EXISTS demo_todos (
  id         serial PRIMARY KEY,
  title      text NOT NULL,
  done       boolean NOT NULL DEFAULT false,
  owner      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;
