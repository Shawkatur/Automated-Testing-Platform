import { db } from '../db/index.js';
import { decryptSecret } from '../crypto.js';
import { accountSchema, type Account } from '../types.js';
import type { Vars } from './interpolate.js';

export interface ResolvedEnvironment {
  id: string | null;
  name: string;
  vars: Vars;
  /** Plain values of secret variables - masked out of every log, request and response we store. */
  secrets: string[];
  /** Named sign-ins (patient, doctor, ...); their fields are in vars as "<name>.<field>". */
  accounts: Account[];
}

/** Load an environment and decrypt its variables. `baseUrl` is always available as a variable. */
export async function resolveEnvironment(environmentId: string | null): Promise<ResolvedEnvironment> {
  if (!environmentId) return { id: null, name: '(none)', vars: { baseUrl: '' }, secrets: [], accounts: [] };
  const [env] = await db().query<{ id: string; name: string; base_url: string; accounts: unknown; repo_url: string; repo_branch: string }>(
    'SELECT id, name, base_url, accounts, repo_url, repo_branch FROM environments WHERE id = $1', [environmentId],
  );
  if (!env) return { id: null, name: '(deleted)', vars: { baseUrl: '' }, secrets: [], accounts: [] };
  const accounts = (Array.isArray(env.accounts) ? env.accounts : []).flatMap((a) => {
    const parsed = accountSchema.safeParse(a);
    return parsed.success ? [parsed.data] : [];
  });
  const rows = await db().query<{ key: string; value: string; is_secret: boolean }>(
    'SELECT key, value, is_secret FROM environment_variables WHERE environment_id = $1', [environmentId],
  );
  const vars: Vars = { baseUrl: env.base_url.replace(/\/$/, '') };
  if (env.repo_url) vars.repoUrl = env.repo_url;
  if (env.repo_branch) vars.repoBranch = env.repo_branch;
  const secrets: string[] = [];
  for (const r of rows) {
    const value = r.is_secret ? decryptSecret(r.value) : r.value;
    vars[r.key] = value;
    if (r.is_secret) secrets.push(value);
  }
  return { id: env.id, name: env.name, vars, secrets, accounts };
}
