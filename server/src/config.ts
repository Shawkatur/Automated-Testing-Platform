import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

/** Absolute path of the `server/` package (works from both `src/` via tsx and compiled `dist/`). */
export const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = resolve(SERVER_ROOT, '..');

const envFile = resolve(REPO_ROOT, '.env');
if (existsSync(envFile) && !process.env.QH_SKIP_DOTENV) {
  process.loadEnvFile(envFile);
}

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}
function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

const port = int('PORT', int('API_PORT', 4000));
const isProd = process.env.NODE_ENV === 'production';

export const config = {
  port,
  isProd,
  publicUrl: str('PUBLIC_URL', `http://localhost:${port}`).replace(/\/$/, ''),
  databaseUrl: process.env.DATABASE_URL || undefined,
  /**
   * Redis connection string. When set, runs are dispatched to separate worker processes (`dist/worker.js`)
   * through Redis and live events are relayed via Redis pub/sub. When empty, runs execute inside the API process.
   */
  redisUrl: process.env.REDIS_URL || undefined,
  /** Base URL of the "Local Demo" environment as seen by the test runners (in Docker: the API's service URL). */
  demoBaseUrl: str('DEMO_BASE_URL', `http://localhost:${port}`).replace(/\/$/, ''),
  /** Express "trust proxy" setting (e.g. `uniquelocal` behind the frontend reverse proxy in Docker). */
  trustProxy: str('TRUST_PROXY', 'loopback'),
  pgliteDir: resolve(SERVER_ROOT, str('PGLITE_DIR', './data/pglite')),
  jwtSecret: str('JWT_SECRET', 'dev-insecure-jwt-secret'),
  secretsKey: str('SECRETS_KEY', 'dev-insecure-secrets-key'),
  adminEmail: str('ADMIN_EMAIL', 'admin@qualityhub.local'),
  adminPassword: str('ADMIN_PASSWORD', 'admin123'),
  runConcurrency: int('RUN_CONCURRENCY', 2),
  defaultTestConcurrency: int('DEFAULT_TEST_CONCURRENCY', 4),
  /** Artifact storage driver: `local` (ARTIFACTS_DIR). See storage/index.ts to add `s3` / `r2`. */
  artifactStorage: str('ARTIFACT_STORAGE', 'local'),
  artifactsDir: resolve(SERVER_ROOT, str('ARTIFACTS_DIR', './data/artifacts')),
  seedDemo: str('SEED_DEMO', 'true') !== 'false',
  /**
   * When an environment has no DB_URL, may database tests/hooks run against the platform's own database?
   * Convenient for the bundled demo, but it lets QA engineers run arbitrary SQL on platform tables - disable in shared deployments.
   */
  allowPlatformDbTarget: str('ALLOW_PLATFORM_DB_TARGET', 'true') !== 'false',
  webDist: resolve(REPO_ROOT, 'web', 'dist'),
};

if (isProd) {
  for (const [key, val] of [['JWT_SECRET', config.jwtSecret], ['SECRETS_KEY', config.secretsKey]] as const) {
    if (val.startsWith('dev-insecure') || val.startsWith('change-me')) {
      throw new Error(`${key} must be set to a strong random value when NODE_ENV=production`);
    }
  }
}
