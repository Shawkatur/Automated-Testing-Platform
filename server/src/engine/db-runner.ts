import { config } from '../config.js';
import { sha256 } from '../crypto.js';
import { db } from '../db/index.js';
import type { DbDefinition } from '../types.js';
import { evaluateAssertions, getPath, type AssertionResult } from './assertions.js';
import { interpolate, type Vars } from './interpolate.js';

export type QueryFn = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

/** Database role that tests use when they target the platform's own PostgreSQL database. */
export const TARGET_ROLE = 'qh_test_target';

/**
 * Create (or refresh) the restricted role used for platform-database tests: it can log in, read and write the
 * demo app's tables (`demo_*`) and nothing else - no users, tokens, secrets or results, and it cannot switch to
 * another role. Its password is derived from SECRETS_KEY, so the API and the workers agree on it.
 */
export async function ensureTargetRole(): Promise<string> {
  const password = sha256(`qh-test-target:${config.secretsKey}`);
  await db().transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('qh_test_target_role'))");
    await tx.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${TARGET_ROLE}') THEN CREATE ROLE ${TARGET_ROLE}; END IF;
      END $$`);
    // The password is hex, so inlining it is safe (ALTER ROLE takes no bind parameters).
    await tx.query(`ALTER ROLE ${TARGET_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    await tx.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${TARGET_ROLE}`);
    await tx.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${TARGET_ROLE}`);
    await tx.query(`GRANT USAGE ON SCHEMA public TO ${TARGET_ROLE}`);
    await tx.query(`DO $$ DECLARE r record; BEGIN
        FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'demo\\_%' LOOP
          EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO ${TARGET_ROLE}', r.tablename);
        END LOOP;
        FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' AND sequencename LIKE 'demo\\_%' LOOP
          EXECUTE format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.%I TO ${TARGET_ROLE}', r.sequencename);
        END LOOP;
      END $$`);
  });
  const url = new URL(config.databaseUrl!);
  url.username = TARGET_ROLE;
  url.password = password;
  return url.toString();
}

let targetUrl: Promise<string> | undefined;

async function openPool(connectionString: string, max: number): Promise<{ query: QueryFn; close: () => Promise<void> }> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max });
  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows as Record<string, unknown>[],
    close: () => pool.end(),
  };
}

/**
 * Returns a query function for the database under test.
 * If the environment defines a `DB_URL` variable a dedicated pg pool is opened against it;
 * otherwise statements run against the platform database (which hosts the demo app's tables) unless
 * ALLOW_PLATFORM_DB_TARGET=false. With PostgreSQL they run as the restricted TARGET_ROLE, so a test cannot read or
 * change platform data (users, roles, secrets). The embedded PGlite database (local single-user development) has no
 * such isolation: there, platform-database tests run with full rights.
 */
export async function createTargetDb(vars: Vars): Promise<{ query: QueryFn; close: () => Promise<void> }> {
  const url = vars.DB_URL;
  if (!url) {
    const refuse = (reason: string) => ({
      query: async (): Promise<never> => { throw new Error(reason); },
      close: async () => undefined,
    });
    if (!config.allowPlatformDbTarget) return refuse('No DB_URL variable is configured for this environment (ALLOW_PLATFORM_DB_TARGET=false)');
    if (db().driver === 'pglite') return { query: (sql, params) => db().query(sql, params), close: async () => undefined };
    targetUrl ??= ensureTargetRole().catch((err: Error) => {
      targetUrl = undefined; // retry on the next run
      throw err;
    });
    try {
      return await openPool(await targetUrl, 2);
    } catch (err) {
      return refuse(`Could not prepare the restricted test-database role: ${(err as Error).message}. Set a DB_URL variable on the environment.`);
    }
  }
  return openPool(url, 4);
}

export interface DbOutcome {
  passed: boolean;
  error?: string;
  request: { sql: string; params: unknown[] };
  response?: { rows: unknown[]; rowCount: number; durationMs: number };
  assertions: AssertionResult[];
  extracted: Vars;
}

/** Run a verification query against the target database and evaluate assertions on `{ rows, rowCount }`. */
export async function runDb(rawDef: DbDefinition, vars: Vars, query: QueryFn): Promise<DbOutcome> {
  const def = interpolate(rawDef, vars);
  const request = { sql: def.sql, params: def.params };
  const started = performance.now();
  let rows: Record<string, unknown>[];
  try {
    rows = await query(def.sql, def.params);
  } catch (err) {
    return { passed: false, error: `SQL error: ${(err as Error).message}`, request, assertions: [], extracted: {} };
  }
  const durationMs = Math.round(performance.now() - started);
  const subject = { rows, rowCount: rows.length };
  const assertions = evaluateAssertions(def.assertions, { body: subject, rowCount: rows.length, durationMs });
  const extracted: Vars = {};
  for (const ex of def.extract) {
    const v = getPath(subject, ex.path);
    if (v !== undefined) extracted[ex.var] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  const failed = assertions.find((a) => !a.passed);
  return { passed: !failed, error: failed?.message, request, response: { rows: rows.slice(0, 200), rowCount: rows.length, durationMs }, assertions, extracted };
}
