import { mkdirSync } from 'node:fs';
import { config } from '../config.js';
import { SCHEMA_SQL } from './schema.js';

/** Minimal database abstraction shared by the node-postgres and PGlite drivers. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly driver: 'postgres' | 'pglite';
  /** Run `fn` in one transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** Run SQL that may contain several statements (no parameters). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

async function createPostgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  return {
    driver: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params);
      return res.rows as T[];
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({ query: async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[] });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

async function createPglite(dir: string | undefined): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir) mkdirSync(dir, { recursive: true });
  const lite = dir ? new PGlite(dir) : new PGlite();
  await lite.waitReady;
  return {
    driver: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await lite.query<T>(sql, params);
      return res.rows;
    },
    transaction: (fn) => lite.transaction((tx) => fn({ query: async <T>(sql: string, params: unknown[] = []) => (await tx.query<T>(sql, params)).rows })),
    async exec(sql) {
      await lite.exec(sql);
    },
    close: () => lite.close(),
  };
}

let instance: Db | undefined;

/** Open (once) the platform database and apply the schema. */
export async function initDb(opts: { url?: string; pgliteDir?: string | null } = {}): Promise<Db> {
  if (instance) return instance;
  const url = opts.url ?? config.databaseUrl;
  instance = url ? await createPostgres(url) : await createPglite(opts.pgliteDir === null ? undefined : (opts.pgliteDir ?? config.pgliteDir));
  await instance.exec(SCHEMA_SQL);
  return instance;
}

export function db(): Db {
  if (!instance) throw new Error('Database not initialised - call initDb() first');
  return instance;
}

export async function closeDb(): Promise<void> {
  await instance?.close();
  instance = undefined;
}

/** Serialise a value for a `$n::jsonb` parameter (identical behaviour on both drivers). */
export const json = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));
