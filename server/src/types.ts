import { z } from 'zod';

export const ROLES = ['admin', 'qa_engineer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const CATEGORIES = ['frontend', 'backend', 'integration', 'e2e'] as const;
export const CASE_TYPES = ['api', 'ui', 'db', 'manual', 'repo'] as const;
export const BROWSERS = ['chromium', 'firefox', 'webkit'] as const;
export const VIEWPORTS = ['desktop', 'tablet', 'mobile'] as const;
export type BrowserName = (typeof BROWSERS)[number];
export type ViewportName = (typeof VIEWPORTS)[number];

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  via: 'session' | 'api_token';
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------
export const COMPARE_OPS = [
  'equals', 'notEquals', 'contains', 'notContains', 'exists', 'notExists',
  'gt', 'gte', 'lt', 'lte', 'matches', 'type', 'length',
] as const;
export type CompareOp = (typeof COMPARE_OPS)[number];

export const assertionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), equals: z.union([z.number().int(), z.array(z.number().int())]) }),
  z.object({ type: z.literal('latency'), lessThan: z.number().positive() }),
  z.object({ type: z.literal('schema'), schema: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('header'), name: z.string().min(1), op: z.enum(COMPARE_OPS).default('exists'), value: z.unknown().optional() }),
  z.object({ type: z.literal('jsonPath'), path: z.string(), op: z.enum(COMPARE_OPS).default('equals'), value: z.unknown().optional() }),
  z.object({ type: z.literal('rowCount'), op: z.enum(COMPARE_OPS).default('equals'), value: z.number() }),
]);
export type Assertion = z.infer<typeof assertionSchema>;

export const extractSchema = z.object({ var: z.string().regex(/^[\w.-]+$/), path: z.string() });

// ---------------------------------------------------------------------------
// Test case definitions (stored as jsonb in test_cases.definition)
// ---------------------------------------------------------------------------
const httpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export const authSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer'), token: z.string() }),
  z.object({ type: z.literal('basic'), username: z.string(), password: z.string() }),
  z.object({ type: z.literal('apiKey'), header: z.string(), value: z.string() }),
]);

export const apiDefinitionSchema = z.object({
  method: httpMethod.default('GET'),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  query: z.record(z.string(), z.string()).default({}),
  auth: authSchema.optional(),
  body: z.unknown().optional(),
  timeoutMs: z.number().int().positive().max(300_000).default(30_000),
  assertions: z.array(assertionSchema).default([]),
  extract: z.array(extractSchema).default([]),
  /** Send the request signed in as this environment account (its API sign-in runs once per run). */
  as: z.string().optional(),
});
export type ApiDefinition = z.infer<typeof apiDefinitionSchema>;

export const dbDefinitionSchema = z.object({
  sql: z.string().min(1),
  params: z.array(z.unknown()).default([]),
  assertions: z.array(assertionSchema).default([]),
  extract: z.array(extractSchema).default([]),
});
export type DbDefinition = z.infer<typeof dbDefinitionSchema>;

const sel = z.string().min(1);
export const uiStepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('goto'), url: z.string() }),
  z.object({ action: z.literal('click'), selector: sel }),
  z.object({ action: z.literal('fill'), selector: sel, value: z.string() }),
  z.object({ action: z.literal('select'), selector: sel, value: z.string() }),
  z.object({ action: z.literal('check'), selector: sel }),
  z.object({ action: z.literal('hover'), selector: sel }),
  z.object({ action: z.literal('press'), selector: sel.optional(), key: z.string() }),
  z.object({ action: z.literal('waitFor'), selector: sel, state: z.enum(['visible', 'hidden', 'attached', 'detached']).default('visible') }),
  z.object({ action: z.literal('wait'), ms: z.number().int().min(0).max(60_000) }),
  z.object({ action: z.literal('expectVisible'), selector: sel }),
  z.object({ action: z.literal('expectHidden'), selector: sel }),
  z.object({ action: z.literal('expectText'), selector: sel, text: z.string(), exact: z.boolean().default(false) }),
  z.object({ action: z.literal('expectCount'), selector: sel, count: z.number().int().min(0) }),
  z.object({ action: z.literal('expectUrl'), contains: z.string() }),
  z.object({ action: z.literal('expectTitle'), contains: z.string() }),
  z.object({ action: z.literal('expectNoHorizontalScroll') }),
  z.object({ action: z.literal('screenshot'), name: z.string().default('step') }),
  /** Run an environment account's browser sign-in steps right here (a fresh sign-in, not the shared session). */
  z.object({ action: z.literal('login'), as: z.string().min(1) }),
  /** Read text from the page into a variable usable as {{var}} in later steps (e.g. a one-time code). */
  z.object({
    action: z.literal('extract'), selector: sel, var: z.string().regex(/^[\w.-]+$/),
    /** Regular expression; the first capture group (or the whole match) is stored. Without it, the full text. */
    pattern: z.string().optional(),
  }),
]);
export type UiStep = z.infer<typeof uiStepSchema>;

export const uiDefinitionSchema = z.object({
  /** Overrides the suite's browser matrix for this case. */
  browsers: z.array(z.enum(BROWSERS)).optional(),
  viewports: z.array(z.enum(VIEWPORTS)).optional(),
  timeoutMs: z.number().int().positive().max(120_000).default(10_000),
  failOnConsoleError: z.boolean().default(false),
  /** Start already signed in as this environment account (signs in once per run and browser, then reuses the session). */
  loginAs: z.string().optional(),
  steps: z.array(uiStepSchema).min(1),
});
export type UiDefinition = z.infer<typeof uiDefinitionSchema>;

// ---------------------------------------------------------------------------
// Environment accounts: named sign-ins (e.g. patient, doctor, admin) that tests reuse
// ---------------------------------------------------------------------------
export const ACCOUNT_NAME_RE = /^[A-Za-z][\w-]*$/;
export const accountSchema = z.object({
  /** Referenced by tests (loginAs / login step / API "as"). Its fields are environment variables "<name>.<field>". */
  name: z.string().max(50).regex(ACCOUNT_NAME_RE, 'Account names start with a letter and may contain letters, digits, _ and -'),
  description: z.string().max(500).default(''),
  /** Browser sign-in. {{account.<field>}} refers to this account's fields; "extract" steps can read on-page codes. */
  uiLogin: z.object({
    steps: z.array(uiStepSchema).min(1),
    timeoutMs: z.number().int().positive().max(120_000).default(30_000),
  }).optional(),
  /** Backend sign-in request; its "extract" values become {{account.<var>}} (and {{<name>.<var>}} in tests). */
  apiLogin: apiDefinitionSchema.omit({ as: true }).optional(),
  /** Headers added to API tests and hooks that run "as" this account, e.g. {"Authorization": "Bearer {{account.token}}"}. */
  apiHeaders: z.record(z.string(), z.string()).default({}),
});
export type Account = z.infer<typeof accountSchema>;

export const manualDefinitionSchema = z.object({
  preconditions: z.string().default(''),
  steps: z.array(z.string()).min(1),
  expected: z.string().default(''),
});

export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const REPO_CHECKS = ['dependencies', 'secrets', 'code'] as const;

/**
 * Repository audit: clones the environment's repository ("Repository URL" / branch, secret variable GIT_TOKEN for
 * private repositories) and scans it statically. The repository's code is never executed.
 */
export const repoDefinitionSchema = z.object({
  checks: z.array(z.enum(REPO_CHECKS)).min(1).default([...REPO_CHECKS]),
  /** The test fails when a finding has this severity or higher. */
  failOn: z.enum(['low', 'medium', 'high', 'critical']).default('high'),
  /** Path prefixes to skip, e.g. ["docs/", "scripts/legacy"]. */
  ignorePaths: z.array(z.string().min(1)).default([]),
  /** Optional overrides of the environment's repository settings. */
  repoUrl: z.string().optional(),
  branch: z.string().optional(),
  timeoutMs: z.number().int().positive().max(600_000).default(180_000),
});
export type RepoDefinition = z.infer<typeof repoDefinitionSchema>;

export const caseDefinitionSchemas = {
  api: apiDefinitionSchema,
  ui: uiDefinitionSchema,
  db: dbDefinitionSchema,
  manual: manualDefinitionSchema,
  repo: repoDefinitionSchema,
} as const;

// ---------------------------------------------------------------------------
// Suite config & hooks
// ---------------------------------------------------------------------------
export const suiteConfigSchema = z.object({
  concurrency: z.number().int().min(1).max(32).optional(),
  retries: z.number().int().min(0).max(5).default(0),
  browsers: z.array(z.enum(BROWSERS)).min(1).default(['chromium']),
  viewports: z.array(z.enum(VIEWPORTS)).min(1).default(['desktop']),
  recordVideo: z.enum(['off', 'on-failure', 'always']).default('on-failure'),
  autoDefects: z.boolean().default(true),
  /** Environment used when a run does not name one (preselected in the Run window, used by CI triggers without "environment"). */
  environmentId: z.string().uuid().optional(),
});
export type SuiteConfig = z.infer<typeof suiteConfigSchema>;

/** A hook step: seed/teardown SQL or an API call (e.g. obtain an auth token and extract it into a variable). */
export const hookStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sql'), name: z.string().default('SQL'), sql: z.string().min(1), params: z.array(z.unknown()).default([]) }),
  z.object({ kind: z.literal('api'), name: z.string().default('API call') }).extend(apiDefinitionSchema.shape),
]);
export type HookStep = z.infer<typeof hookStepSchema>;

export const suiteHooksSchema = z.object({
  beforeAll: z.array(hookStepSchema).default([]),
  afterAll: z.array(hookStepSchema).default([]),
});
export type SuiteHooks = z.infer<typeof suiteHooksSchema>;

export type ResultStatus = 'queued' | 'running' | 'passed' | 'failed' | 'flaky' | 'skipped' | 'pending' | 'error';
export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'error';
