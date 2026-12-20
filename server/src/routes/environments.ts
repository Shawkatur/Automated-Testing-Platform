import { Router } from 'express';
import { z } from 'zod';
import { adminOnly, canWrite } from '../auth/index.js';
import { encryptSecret } from '../crypto.js';
import { db, type Queryable } from '../db/index.js';
import { HttpError, notFound, parse, uuidParam } from '../http.js';
import { accountSchema } from '../types.js';
import { validateBranch, validateRepoUrl } from '../engine/repo-scanner.js';

export const environmentsRouter = Router();

const SECRET_MASK = '••••••••';

async function loadEnvironment(id: string) {
  const [env] = await db().query('SELECT * FROM environments WHERE id = $1', [id]);
  if (!env) throw notFound('Environment');
  const vars = await db().query<{ key: string; value: string; is_secret: boolean }>(
    'SELECT key, value, is_secret FROM environment_variables WHERE environment_id = $1 ORDER BY key', [id],
  );
  // Secret values never leave the server.
  return { ...env, variables: vars.map((v) => ({ key: v.key, isSecret: v.is_secret, value: v.is_secret ? SECRET_MASK : v.value })) };
}

environmentsRouter.get('/', async (_req, res) => {
  res.json(await db().query(
    `SELECT e.*, (SELECT count(*)::int FROM environment_variables v WHERE v.environment_id = e.id) AS variable_count,
            jsonb_array_length(e.accounts) AS account_count
       FROM environments e ORDER BY e.created_at`,
  ));
});

environmentsRouter.get('/:id', async (req, res) => {
  res.json(await loadEnvironment(uuidParam(req)));
});

const variableSchema = z.object({
  key: z.string().regex(/^[A-Za-z_][\w.-]*$/, 'Variable names may contain letters, digits, _ . -'),
  /** Omit (or send the mask) for an existing secret to keep its stored value. */
  value: z.string().optional(),
  isSecret: z.boolean().default(false),
  /** The variable's stored name before a rename, so an unchanged secret keeps its value under the new name. */
  previousKey: z.string().optional(),
});
const envSchema = z.object({
  name: z.string().min(1).max(100),
  baseUrl: z.string().url(),
  description: z.string().max(2000).default(''),
  variables: z.array(variableSchema).default([]),
  /** Named sign-ins; credentials go in variables named "<account>.<field>" (e.g. patient.email, patient.password). */
  accounts: z.array(accountSchema).default([]),
  /** Git repository audited by "repo" test cases (private repositories: secret variable GIT_TOKEN). */
  repoUrl: z.string().max(500).default(''),
  repoBranch: z.string().max(200).default(''),
}).superRefine((env, ctx) => {
  if (env.repoUrl.trim()) {
    try { env.repoUrl = validateRepoUrl(env.repoUrl); } catch (e) { ctx.addIssue({ code: 'custom', path: ['repoUrl'], message: (e as Error).message }); }
  }
  try { env.repoBranch = validateBranch(env.repoBranch.trim()); } catch (e) { ctx.addIssue({ code: 'custom', path: ['repoBranch'], message: (e as Error).message }); }
  const names = env.accounts.map((a) => a.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) ctx.addIssue({ code: 'custom', path: ['accounts'], message: `Duplicate account name "${dup}"` });
  const keys = env.variables.map((v) => v.key);
  const dupKey = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dupKey) ctx.addIssue({ code: 'custom', path: ['variables'], message: `Variable "${dupKey}" is defined more than once` });
});

/** Account sign-in steps may not use "login" themselves (it would recurse). */
function checkAccounts(accounts: z.infer<typeof accountSchema>[]): void {
  for (const a of accounts) {
    if (a.uiLogin?.steps.some((st) => st.action === 'login')) throw new HttpError(400, `Account "${a.name}": sign-in steps cannot contain a "login" step`);
  }
}

/** Replace an environment's variables (call inside a transaction so a failure cannot lose stored secrets). */
async function saveVariables(tx: Queryable, envId: string, variables: z.infer<typeof variableSchema>[]) {
  const existing = await tx.query<{ key: string; value: string; is_secret: boolean }>(
    'SELECT key, value, is_secret FROM environment_variables WHERE environment_id = $1', [envId],
  );
  const byKey = new Map(existing.map((e) => [e.key, e]));
  await tx.query('DELETE FROM environment_variables WHERE environment_id = $1', [envId]);
  for (const v of variables) {
    let stored: string;
    const prev = byKey.get(v.previousKey ?? v.key);
    const unchanged = v.value === undefined || v.value === SECRET_MASK;
    if (v.isSecret && unchanged) {
      // Keep the encrypted value; never silently replace a secret with an empty one.
      if (!prev?.is_secret) throw new HttpError(400, `Secret "${v.key}" has no value - enter it again`);
      stored = prev.value;
    } else if (v.isSecret) stored = encryptSecret(v.value ?? '');
    else stored = v.value ?? '';
    await tx.query(
      'INSERT INTO environment_variables (environment_id, key, value, is_secret) VALUES ($1, $2, $3, $4)',
      [envId, v.key, stored, v.isSecret],
    );
  }
}

environmentsRouter.post('/', canWrite, async (req, res) => {
  const body = parse(envSchema, req.body);
  checkAccounts(body.accounts);
  const id = await db().transaction(async (tx) => {
    const [env] = await tx.query<{ id: string }>(
      'INSERT INTO environments (name, base_url, description, accounts, repo_url, repo_branch) VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id',
      [body.name, body.baseUrl, body.description, JSON.stringify(body.accounts), body.repoUrl, body.repoBranch],
    );
    await saveVariables(tx, env!.id, body.variables);
    return env!.id;
  });
  res.status(201).json(await loadEnvironment(id));
});

environmentsRouter.put('/:id', canWrite, async (req, res) => {
  const id = uuidParam(req);
  const body = parse(envSchema, req.body);
  checkAccounts(body.accounts);
  await db().transaction(async (tx) => {
    const [env] = await tx.query<{ id: string }>(
      'UPDATE environments SET name = $2, base_url = $3, description = $4, accounts = $5::jsonb, repo_url = $6, repo_branch = $7, updated_at = now() WHERE id = $1 RETURNING id',
      [id, body.name, body.baseUrl, body.description, JSON.stringify(body.accounts), body.repoUrl, body.repoBranch],
    );
    if (!env) throw notFound('Environment');
    await saveVariables(tx, id, body.variables);
  });
  res.json(await loadEnvironment(id));
});

environmentsRouter.delete('/:id', adminOnly, async (req, res) => {
  await db().query('DELETE FROM environments WHERE id = $1', [uuidParam(req)]);
  res.status(204).end();
});
