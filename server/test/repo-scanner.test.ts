import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { judge, runRepoScan, scanDirectory, validateBranch, validateRepoUrl } from '../src/engine/repo-scanner.js';
import { repoDefinitionSchema } from '../src/types.js';

// Fake credentials are assembled at runtime so this file contains nothing that looks like a real key.
const FAKE_AWS = 'AKIA' + 'Q7'.repeat(8);
const FAKE_GH = 'ghp' + '_' + 'a1B2'.repeat(9);
const PEM = '-----BEGIN ' + 'RSA PRIVATE KEY-----';

const root = mkdtempSync(join(tmpdir(), 'qh-scan-test-'));
const put = (rel: string, text: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
};
put('src/config.js', `export const aws = "${FAKE_AWS}";\nconst token = '${FAKE_GH}';\n`);
put('src/db.ts', 'export const find = (id: string) => db.query(`SELECT * FROM users WHERE id = ${id}`);\n');
put('src/safe.ts', 'export const find = (id: string) => db.query("SELECT * FROM users WHERE id = $1", [id]);\nexport const all = () => db.query(`SELECT ${COLUMNS} FROM users`);\n');
put('src/view.tsx', 'export const V = ({ html }) => <div dangerouslySetInnerHTML={{ __html: html }} />;\n');
put('src/run.js', 'require("child_process").exec(`git log ${branch}`);\n');
put('src/settings.py', 'password = "changeme123"\nAPI_KEY = "k8sjd83jdks93jd"\n');
put('.env', 'DATABASE_URL=postgres://app:' + 's3cretpw' + '@db:5432/app\n');
put('.env.example', 'DATABASE_URL=postgres://app:change-me@db:5432/app\n');
put('keys/id_rsa', `${PEM}\nMIIE...\n`);
put('test/fixtures.test.ts', 'eval("1+1");\n');
put('docs/legacy/old.js', 'eval(x);\n');
put('node_modules/pkg/index.js', `const k = "${FAKE_AWS}";\n`);
try { symlinkSync('/etc/hostname', join(root, 'src/link.txt')); } catch { /* symlinks need privileges on Windows */ }

afterAll(() => rmSync(root, { recursive: true, force: true }));

const def = (over: Record<string, unknown> = {}) => repoDefinitionSchema.parse({ checks: ['secrets', 'code'], ...over });

describe('repository scanner', () => {
  it('finds committed credentials, with values masked', async () => {
    const { findings } = await scanDirectory(root, def({ checks: ['secrets'] }));
    const at = (file: string) => findings.filter((f) => f.file === file).map((f) => f.title);
    expect(at('src/config.js')).toEqual(expect.arrayContaining(['AWS access key', 'GitHub token']));
    expect(at('keys/id_rsa')).toContain('Private key');
    expect(at('.env')).toEqual(expect.arrayContaining(['Environment file committed to the repository', 'Database URL with password']));
    expect(at('.env.example')).toEqual([]); // template with a placeholder password
    expect(at('src/settings.py')).toEqual(['Hard-coded password or key']); // "changeme123" is a placeholder, the API key is not
    expect(findings.some((f) => f.file?.startsWith('node_modules/'))).toBe(false);
    expect(JSON.stringify(findings)).not.toContain(FAKE_AWS);
    expect(JSON.stringify(findings)).not.toContain(FAKE_GH);
  });

  it('flags risky code patterns but not parameterised queries or test files', async () => {
    const { findings } = await scanDirectory(root, def({ checks: ['code'], ignorePaths: ['docs/legacy'] }));
    const titles = (file: string) => findings.filter((f) => f.file === file).map((f) => f.title);
    expect(titles('src/db.ts')).toEqual(['SQL built from strings']);
    expect(titles('src/safe.ts')).toEqual([]);
    expect(titles('src/view.tsx')).toEqual(['dangerouslySetInnerHTML']);
    expect(titles('src/run.js')).toEqual(['Shell command built from strings']);
    expect(titles('test/fixtures.test.ts')).toEqual([]);
    expect(titles('docs/legacy/old.js')).toEqual([]);
    expect(findings.some((f) => f.file === 'src/link.txt')).toBe(false);
  });

  it('fails only on findings at or above the failOn severity', async () => {
    const { findings } = await scanDirectory(root, def());
    expect(judge(findings, def({ failOn: 'high' })).every((a) => !a.passed)).toBe(true); // secrets: critical, code: high
    const onlyMedium = findings.filter((f) => f.severity === 'medium');
    expect(judge(onlyMedium, def({ failOn: 'high' })).every((a) => a.passed)).toBe(true);
    expect(judge(onlyMedium, def({ failOn: 'medium' })).some((a) => !a.passed)).toBe(true);
  });

  it('only accepts https repository URLs without embedded credentials', () => {
    expect(validateRepoUrl('https://github.com/owner/repo/')).toBe('https://github.com/owner/repo');
    expect(() => validateRepoUrl('http://github.com/owner/repo')).toThrow(/https/);
    expect(() => validateRepoUrl('file:///etc')).toThrow(/https/);
    expect(() => validateRepoUrl('https://user:pw@github.com/owner/repo')).toThrow(/GIT_TOKEN/);
    expect(() => validateRepoUrl('git@github.com:owner/repo.git')).toThrow();
    expect(() => validateBranch('--upload-pack=evil')).toThrow();
    expect(validateBranch('release/1.2')).toBe('release/1.2');
  });

  it('explains a missing repository setting', async () => {
    const out = await runRepoScan(def(), { baseUrl: '' });
    expect(out.passed).toBe(false);
    expect(out.error).toMatch(/Repository URL/);
  });
});
