/**
 * Repository audit ("repo" test cases): shallow-clone the environment's Git repository and scan it statically for
 * vulnerable npm dependencies, committed credentials and risky code patterns.
 *
 * Safety: the cloned repository is untrusted and the runner has access to the platform database and secrets, so
 * NOTHING from the repository is ever executed - no install scripts, builds or tests. Files are only read (symlinks
 * are never followed), and `npm audit` runs on a copy of package.json + package-lock.json in an empty folder, so the
 * repository's own .npmrc and scripts are never loaded.
 */
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, relative, sep } from 'node:path';
import type { RepoDefinition, Severity } from '../types.js';
import type { AssertionResult } from './assertions.js';
import type { Vars } from './interpolate.js';

export const SEVERITY_ORDER: Severity[] = ['info', 'low', 'medium', 'high', 'critical'];
const rank = (s: Severity) => SEVERITY_ORDER.indexOf(s);

export interface Finding {
  check: 'dependencies' | 'secrets' | 'code';
  severity: Severity;
  title: string;
  file?: string;
  line?: number;
  detail?: string;
}

export interface RepoOutcome {
  passed: boolean;
  error?: string;
  request: { repo: string; branch: string; commit?: string; checks: string[]; failOn: Severity };
  response?: { summary: Record<Severity, number>; filesScanned: number; durationMs: number; findings: Finding[]; truncated?: boolean; notes: string[] };
  assertions: AssertionResult[];
  logs: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Repository URL / clone
// ---------------------------------------------------------------------------------------------------------------

/** Validate a repository URL: https only, no credentials in the URL (use the GIT_TOKEN secret variable). */
export function validateRepoUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error(`"${raw}" is not a valid URL - use the repository's https:// address`); }
  if (url.protocol !== 'https:') throw new Error('Only https:// repository URLs are supported (e.g. https://github.com/owner/repo)');
  if (url.username || url.password) throw new Error('Do not put credentials in the repository URL - add a secret variable GIT_TOKEN to the environment instead');
  return url.toString().replace(/\/$/, '');
}

export function validateBranch(branch: string): string {
  if (branch && (!/^[\w./-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..'))) throw new Error(`Invalid branch name "${branch}"`);
  return branch;
}

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; shell?: boolean }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, shell: opts.shell },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        if (e && (typeof e.code === 'string' || e.killed)) {
          reject(new Error(e.killed ? `${cmd} timed out after ${opts.timeoutMs}ms` : e.code === 'ENOENT' ? `"${cmd}" is not installed on the test runner` : e.message));
          return;
        }
        resolve({ code: typeof e?.code === 'number' ? e.code : 0, stdout: String(stdout), stderr: String(stderr) });
      });
  });
}

/**
 * Git configuration passed through the environment (not argv, so the token never shows in process listings).
 * `work` is a private scratch folder: an empty file stands in for the user's global config and an empty folder
 * for hooks (the OS null device is not accepted as a config file by Git for Windows).
 */
async function gitEnv(token: string | undefined, work: string): Promise<NodeJS.ProcessEnv> {
  const globalConfig = join(work, 'gitconfig');
  await writeFile(globalConfig, '');
  const cfg: [string, string][] = [
    ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], // https only, also for redirects
    ['core.symlinks', 'false'], ['core.longpaths', 'true'], ['core.hooksPath', join(work, 'no-hooks')],
    ['credential.helper', ''],
  ];
  if (token) cfg.push(['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  const env: NodeJS.ProcessEnv = {
    ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_COUNT: String(cfg.length),
  };
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

async function cloneRepo(url: string, branch: string, token: string | undefined, work: string, dir: string, timeoutMs: number): Promise<string> {
  const args = ['clone', '--depth', '1', '--no-tags', '--single-branch', ...(branch ? ['--branch', branch] : []), '--', url, dir];
  const env = await gitEnv(token, work);
  const res = await run('git', args, { env, timeoutMs });
  if (res.code !== 0) {
    const msg = res.stderr.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Cloning into')).join(' ').slice(0, 400);
    const hint = /authentication|could not read Username|not found|403|401/i.test(msg)
      ? token ? ' - check that GIT_TOKEN can read this repository' : ' - private repository? Add a secret variable GIT_TOKEN to the environment'
      : '';
    throw new Error(`git clone failed: ${msg || `exit code ${res.code}`}${hint}`);
  }
  const head = await run('git', ['-C', dir, 'rev-parse', 'HEAD'], { env, timeoutMs: 10_000 });
  return head.stdout.trim();
}

// ---------------------------------------------------------------------------------------------------------------
// File walking
// ---------------------------------------------------------------------------------------------------------------

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.venv', 'venv', '__pycache__', 'target', 'bower_components']);
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg', '.pdf', '.zip', '.gz', '.tgz', '.jar', '.woff', '.woff2', '.ttf', '.eot',
  '.mp4', '.webm', '.mp3', '.wav', '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.pyc', '.wasm']);
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;

interface RepoFile { rel: string; abs: string }

async function walk(root: string, ignore: string[]): Promise<{ files: RepoFile[]; truncated: boolean }> {
  const files: RepoFile[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join('/');
      if (entry.isSymbolicLink() || ignore.some((p) => rel === p || rel.startsWith(p.replace(/\/?$/, '/')))) continue;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) stack.push(abs); continue; }
      if (!entry.isFile() || BINARY_EXT.has(extname(entry.name).toLowerCase()) || /\.min\.(js|css)$/.test(entry.name)) continue;
      if (files.length >= MAX_FILES) return { files, truncated: true };
      files.push({ rel, abs });
    }
  }
  return { files: files.sort((a, b) => a.rel.localeCompare(b.rel)), truncated: false };
}

async function readText(file: RepoFile): Promise<string | null> {
  const st = await lstat(file.abs);
  if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
  const buf = await readFile(file.abs);
  if (buf.subarray(0, 8000).includes(0)) return null; // binary
  return buf.toString('utf8');
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------------------------------

const SECRET_RULES: { title: string; severity: Severity; re: RegExp }[] = [
  { title: 'AWS access key', severity: 'critical', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { title: 'GitHub token', severity: 'critical', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { title: 'Private key', severity: 'critical', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { title: 'Stripe live key', severity: 'critical', re: /\b[rs]k_live_[A-Za-z0-9]{20,}\b/ },
  { title: 'Anthropic API key', severity: 'critical', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { title: 'OpenAI-style API key', severity: 'high', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { title: 'Slack token', severity: 'high', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { title: 'Google API key', severity: 'high', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { title: 'Database URL with password', severity: 'high', re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^:\s'"/@]+:([^@\s'"/]{3,})@/ },
  { title: 'Hard-coded password or key', severity: 'medium', re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["']([^"'\s]{8,})["']/i },
];

/** Values that are obviously placeholders, not real credentials. */
const PLACEHOLDER = /^(?:\$\{|\{\{|<|%|process\.env|os\.environ|env\(|change[-_]?me|your[-_]|example|sample|dummy|placeholder|test|fake|x{4,}|\*{3,}|\.{3})|example|changeme|change-me|placeholder|xxxx/i;

const maskValue = (v: string) => (v.length <= 8 ? '••••' : `${v.slice(0, 4)}••••${v.slice(-2)}`);
const ENV_FILE = /^\.env(?:\..+)?$/i;
const ENV_TEMPLATE = /\.(?:example|sample|template|dist|defaults?)$/i;

function scanSecrets(file: RepoFile, text: string, out: Finding[]): void {
  const name = basename(file.rel);
  if (ENV_FILE.test(name) && !ENV_TEMPLATE.test(name)) {
    out.push({ check: 'secrets', severity: 'high', title: 'Environment file committed to the repository', file: file.rel,
      detail: 'Files like .env usually hold real credentials - remove it from Git (and its history), add it to .gitignore and rotate the values' });
  }
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.length > 2000) return; // minified / generated
    for (const rule of SECRET_RULES) {
      const m = rule.re.exec(line);
      if (!m) continue;
      const value = m[1] ?? m[0];
      if (rule.severity !== 'critical' && PLACEHOLDER.test(value)) continue;
      out.push({ check: 'secrets', severity: rule.severity, title: rule.title, file: file.rel, line: i + 1, detail: `value ${maskValue(value)}` });
      break; // one finding per line
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Risky code patterns
// ---------------------------------------------------------------------------------------------------------------

const CODE_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '.py', '.php', '.rb', '.go', '.java', '.cs']);
const TEST_FILE = /(?:^|\/)(?:test|tests|__tests__|spec|e2e|fixtures?)\/|\.(?:test|spec)\.[a-z]+$/i;

const CODE_RULES: { title: string; severity: Severity; re: RegExp; ext?: string[]; detail: string }[] = [
  { title: 'SQL built from strings', severity: 'high', detail: 'Possible SQL injection - pass values as query parameters instead of building the SQL text',
    // Case-sensitive on purpose: ${ALL_CAPS} interpolations are constants (e.g. a column list), not user input.
    re: /\b(?:query|execute|exec|raw|prepare)\s*\(\s*(?:`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE|select|insert|update|delete)\b[^`]*\$\{(?![A-Z][A-Z0-9_]*\})|["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE|select|insert|update|delete)\b[^"']*["']\s*\+|f["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE|select|insert|update|delete)\b[^"']*\{)/ },
  { title: 'Shell command built from strings', severity: 'high', detail: 'Possible command injection - use execFile/spawn with an argument array',
    re: /\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+)/, ext: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'] },
  { title: 'subprocess with shell=True', severity: 'medium', detail: 'Possible command injection when arguments include user input', re: /\bsubprocess\.\w+\([^)]*shell\s*=\s*True/, ext: ['.py'] },
  { title: 'eval()', severity: 'medium', detail: 'Executes a string as code', re: /(?<![\w.$])eval\s*\(/, ext: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.php', '.vue', '.svelte'] },
  { title: 'new Function()', severity: 'medium', detail: 'Executes a string as code', re: /\bnew\s+Function\s*\(/ },
  { title: 'dangerouslySetInnerHTML', severity: 'medium', detail: 'Possible cross-site scripting unless the HTML is sanitised', re: /dangerouslySetInnerHTML/ },
  { title: 'innerHTML assignment', severity: 'low', detail: 'Possible cross-site scripting unless the HTML is sanitised', re: /\.(?:innerHTML|outerHTML)\s*=(?!=)/ },
  { title: 'v-html', severity: 'low', detail: 'Possible cross-site scripting unless the HTML is sanitised', re: /\bv-html\s*=/, ext: ['.vue'] },
  { title: 'TLS certificate checks disabled', severity: 'medium', detail: 'Connections can be intercepted',
    re: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true/ },
  { title: 'Unsafe deserialisation', severity: 'medium', detail: 'Loading untrusted data this way can run code', re: /\bpickle\.loads?\(|\byaml\.load\((?![^)]*Loader)|\bunserialize\s*\(/ },
  { title: 'JWT verified without a fixed algorithm list', severity: 'low', detail: 'Pass { algorithms: [...] } to jwt.verify',
    re: /\bjwt\.verify\s*\(\s*[^,()]+,\s*[^,()]+\)/, ext: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'] },
  { title: 'Weak hash for passwords', severity: 'medium', detail: 'Use bcrypt, scrypt or argon2 for passwords', re: /(?:md5|sha1)\s*\([^)]*pass/i },
];

function scanCode(file: RepoFile, text: string, out: Finding[]): void {
  const ext = extname(file.rel).toLowerCase();
  if (!CODE_EXT.has(ext) || TEST_FILE.test(file.rel)) return;
  text.split('\n').forEach((line, i) => {
    if (line.length > 2000) return;
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) return;
    for (const rule of CODE_RULES) {
      if (rule.ext && !rule.ext.includes(ext)) continue;
      if (rule.re.test(line)) {
        out.push({ check: 'code', severity: rule.severity, title: rule.title, file: file.rel, line: i + 1, detail: `${rule.detail}: ${trimmed.slice(0, 160)}` });
      }
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Dependencies (npm audit on lockfile copies)
// ---------------------------------------------------------------------------------------------------------------

const NPM_SEVERITY: Record<string, Severity> = { critical: 'critical', high: 'high', moderate: 'medium', low: 'low', info: 'info' };

interface NpmAuditReport {
  vulnerabilities?: Record<string, { name: string; severity: string; range?: string; isDirect?: boolean; fixAvailable?: unknown;
    via?: (string | { title?: string; url?: string; source?: number })[] }>;
  error?: { summary?: string; detail?: string };
}

async function auditNpm(files: RepoFile[], timeoutMs: number, out: Finding[], notes: string[]): Promise<void> {
  const locks = files.filter((f) => basename(f.rel) === 'package-lock.json' || basename(f.rel) === 'npm-shrinkwrap.json').slice(0, 10);
  const otherLocks = files.filter((f) => ['yarn.lock', 'pnpm-lock.yaml', 'requirements.txt', 'Pipfile.lock', 'poetry.lock', 'Gemfile.lock', 'go.sum', 'composer.lock'].includes(basename(f.rel)));
  if (otherLocks.length) notes.push(`Not audited (only npm lockfiles are supported): ${[...new Set(otherLocks.map((f) => basename(f.rel)))].join(', ')}`);
  if (!locks.length) { notes.push('No package-lock.json found - npm dependency audit skipped'); return; }

  for (const lock of locks) {
    const dir = lock.rel.includes('/') ? lock.rel.slice(0, lock.rel.lastIndexOf('/')) : '.';
    const work = await mkdtemp(join(tmpdir(), 'qh-audit-'));
    try {
      await copyFile(lock.abs, join(work, basename(lock.rel)));
      const pkg = files.find((f) => f.rel === (dir === '.' ? 'package.json' : `${dir}/package.json`));
      if (pkg) await copyFile(pkg.abs, join(work, 'package.json'));
      else await writeFile(join(work, 'package.json'), '{}');
      await writeFile(join(work, '.npmrc'), ''); // no repository .npmrc is ever read
      const args = ['audit', '--package-lock-only', '--json', '--ignore-scripts', '--registry=https://registry.npmjs.org/'];
      // npm is a .cmd script on Windows and needs the shell; the command line is fixed text, never repository data.
      const win = process.platform === 'win32';
      const res = await run(win ? `npm.cmd ${args.join(' ')}` : 'npm', win ? [] : args, {
        cwd: work, timeoutMs, shell: win,
        env: { ...process.env, npm_config_userconfig: join(work, '.npmrc'), npm_config_update_notifier: 'false', npm_config_fund: 'false' },
      });
      let report: NpmAuditReport;
      try { report = JSON.parse(res.stdout) as NpmAuditReport; } catch { throw new Error(`npm audit produced no report (${res.stderr.trim().split('\n')[0] ?? `exit ${res.code}`})`); }
      if (report.error) throw new Error(report.error.summary ?? 'npm audit failed');
      for (const v of Object.values(report.vulnerabilities ?? {})) {
        const advisory = (v.via ?? []).find((x): x is { title?: string; url?: string } => typeof x === 'object');
        const fix = v.fixAvailable === true ? 'fix available (npm audit fix)' : v.fixAvailable ? 'fix requires a major upgrade' : 'no fix available yet';
        out.push({ check: 'dependencies', severity: NPM_SEVERITY[v.severity] ?? 'medium', title: `${v.name} ${v.range ?? ''}`.trim(),
          file: lock.rel, detail: `${advisory?.title ?? `via ${(v.via ?? []).filter((x) => typeof x === 'string').join(', ')}`}${advisory?.url ? ` (${advisory.url})` : ''}${v.isDirect ? ' · direct dependency' : ''} · ${fix}` });
      }
      notes.push(`npm audit: ${lock.rel} - ${Object.keys(report.vulnerabilities ?? {}).length} vulnerable package(s)`);
    } catch (err) {
      notes.push(`npm audit of ${lock.rel} failed: ${(err as Error).message}`);
      out.push({ check: 'dependencies', severity: 'info', title: 'Dependency audit could not run', file: lock.rel, detail: (err as Error).message });
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------------------------

const CHECK_LABEL: Record<Finding['check'], string> = {
  dependencies: 'no vulnerable npm dependencies', secrets: 'no credentials committed', code: 'no risky code patterns',
};
const MAX_FINDINGS = 300;

/** Scan an already checked-out directory (also used by the tests). */
export async function scanDirectory(root: string, def: RepoDefinition): Promise<{ findings: Finding[]; filesScanned: number; truncated: boolean; notes: string[] }> {
  const notes: string[] = [];
  const { files, truncated } = await walk(root, def.ignorePaths);
  if (truncated) notes.push(`Only the first ${MAX_FILES} files were scanned`);
  const findings: Finding[] = [];
  if (def.checks.includes('secrets') || def.checks.includes('code')) {
    for (const f of files) {
      const text = await readText(f).catch(() => null);
      if (text === null) continue;
      if (def.checks.includes('secrets')) scanSecrets(f, text, findings);
      if (def.checks.includes('code')) scanCode(f, text, findings);
    }
  }
  if (def.checks.includes('dependencies')) await auditNpm(files, Math.min(def.timeoutMs, 120_000), findings, notes);
  findings.sort((a, b) => rank(b.severity) - rank(a.severity) || (a.file ?? '').localeCompare(b.file ?? '') || (a.line ?? 0) - (b.line ?? 0));
  return { findings, filesScanned: files.length, truncated, notes };
}

/** Turn findings into pass/fail assertions (one per check) using the case's failOn threshold. */
export function judge(findings: Finding[], def: RepoDefinition): AssertionResult[] {
  return def.checks.map((check) => {
    const blocking = findings.filter((f) => f.check === check && rank(f.severity) >= rank(def.failOn));
    const all = findings.filter((f) => f.check === check && f.severity !== 'info').length;
    return {
      type: 'repo', description: `${CHECK_LABEL[check]} (severity ${def.failOn} or above)`, passed: blocking.length === 0,
      expected: 0, actual: blocking.length,
      message: blocking.length
        ? `${blocking.length} ${check} finding(s) at ${def.failOn} or above, e.g. ${blocking[0]!.title}${blocking[0]!.file ? ` in ${blocking[0]!.file}${blocking[0]!.line ? `:${blocking[0]!.line}` : ''}` : ''}`
        : all ? `${all} lower-severity finding(s)` : undefined,
    };
  });
}

/** Clone the environment's repository ({{repoUrl}} / {{repoBranch}}, optional GIT_TOKEN secret) and audit it. */
export async function runRepoScan(def: RepoDefinition, vars: Vars, signal?: AbortSignal): Promise<RepoOutcome> {
  const started = performance.now();
  const logs: string[] = [];
  const rawUrl = (def.repoUrl ?? vars.repoUrl ?? '').trim();
  const branch = (def.branch ?? vars.repoBranch ?? '').trim();
  const request = { repo: rawUrl, branch: branch || '(default)', checks: def.checks, failOn: def.failOn } as RepoOutcome['request'];
  if (!rawUrl) {
    return { passed: false, error: 'No repository configured - set "Repository URL" on the environment (Environments page)', request, assertions: [], logs };
  }
  const dir = await mkdtemp(join(tmpdir(), 'qh-repo-'));
  try {
    const url = validateRepoUrl(rawUrl);
    validateBranch(branch);
    if (signal?.aborted) throw new Error('Run cancelled');
    request.commit = await cloneRepo(url, branch, vars.GIT_TOKEN || undefined, dir, join(dir, 'repo'), def.timeoutMs);
    logs.push(`cloned ${url}${branch ? ` (${branch})` : ''} at ${request.commit.slice(0, 12)}`);
    const { findings, filesScanned, truncated, notes } = await scanDirectory(join(dir, 'repo'), def);
    logs.push(...notes, `scanned ${filesScanned} file(s): ${findings.length} finding(s)`);
    const summary = Object.fromEntries(SEVERITY_ORDER.map((s) => [s, findings.filter((f) => f.severity === s).length])) as Record<Severity, number>;
    const assertions = judge(findings, def);
    const failed = assertions.find((a) => !a.passed);
    return {
      passed: !failed, error: failed?.message, request, assertions, logs,
      response: { summary, filesScanned, durationMs: Math.round(performance.now() - started), findings: findings.slice(0, MAX_FINDINGS),
        truncated: truncated || findings.length > MAX_FINDINGS || undefined, notes },
    };
  } catch (err) {
    return { passed: false, error: (err as Error).message, request, assertions: [], logs };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
