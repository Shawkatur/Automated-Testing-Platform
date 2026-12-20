import { useState } from 'react';
import { api, type Account, type Environment } from '../api';
import { useAuth } from '../auth';
import { Empty, ErrorBox, Icon, Modal, Spinner, useLoad, useToast } from '../components/ui';

export function EnvironmentsPage() {
  const { data, error, loading, reload } = useLoad(() => api.environments(), []);
  const { canWrite, isAdmin } = useAuth();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const toast = useToast();
  const remove = async (e: Environment) => {
    if (!window.confirm(`Delete environment "${e.name}"?`)) return;
    await api.deleteEnvironment(e.id); toast('Environment deleted'); reload();
  };
  return (
    <>
      <div className="page-head">
        <div><h1>Environments</h1><div className="sub">Target base URLs, variables and encrypted secrets injected into tests</div></div>
        <span className="spacer" />
        {canWrite && <button className="btn primary" onClick={() => setEditing('new')}><Icon name="plus" />New environment</button>}
      </div>
      <ErrorBox error={error} />
      {loading && !data && <Spinner />}
      {data && (
        <div className="card table-wrap">
          {data.length ? (
            <table className="tbl">
              <thead><tr><th>Name</th><th>Base URL</th><th className="num">Accounts</th><th className="num">Variables</th><th /></tr></thead>
              <tbody>{data.map((e) => (
                <tr key={e.id}>
                  <td><div style={{ fontWeight: 500 }}>{e.name}</div><div className="small muted">{e.description}</div></td>
                  <td className="mono small">{e.base_url}</td>
                  <td className="num">{e.account_count ?? 0}</td>
                  <td className="num">{e.variable_count}</td>
                  <td className="num">
                    <button className="btn sm" onClick={() => setEditing(e.id)}>{canWrite ? <><Icon name="edit" />Edit</> : 'View'}</button>
                    {isAdmin && <button className="btn ghost sm danger" onClick={() => remove(e)} aria-label="Delete"><Icon name="trash" /></button>}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          ) : <Empty>No environments yet.</Empty>}
        </div>
      )}
      {editing && <EnvironmentEditor id={editing === 'new' ? null : editing} readOnly={!canWrite} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); toast('Environment saved'); reload(); }} />}
    </>
  );
}

/** `storedKey`: the variable's full name as saved on the server (lets a renamed secret keep its stored value). */
type Var = { key: string; value: string; isSecret: boolean; stored?: boolean; storedKey?: string };
const MASK = '••••••••';

/** Editable account: fields become variables "<name>.<key>"; the sign-in definitions are edited as JSON text. */
type AccountDraft = { name: string; description: string; fields: Var[]; uiLogin: string; apiLogin: string; apiHeaders: string };

const json = (v: unknown) => (v === undefined || v === null || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) ? '' : JSON.stringify(v, null, 2));

const NEW_ACCOUNT: AccountDraft = {
  name: '', description: '',
  fields: [{ key: 'email', value: '', isSecret: false }, { key: 'password', value: '', isSecret: true }],
  uiLogin: json([
    { action: 'goto', url: '/login' },
    { action: 'fill', selector: '#email', value: '{{account.email}}' },
    { action: 'fill', selector: '#password', value: '{{account.password}}' },
    { action: 'click', selector: 'button[type=submit]' },
    { action: 'waitFor', selector: 'text=Sign out' },
  ]),
  apiLogin: '', apiHeaders: '',
};

function toDraft(a: Account, vars: Var[]): AccountDraft {
  const prefix = `${a.name}.`;
  return {
    name: a.name, description: a.description ?? '',
    fields: vars.filter((v) => v.key.startsWith(prefix)).map((v) => ({ ...v, key: v.key.slice(prefix.length) })),
    // The database reorders JSON keys; show "action" first so steps read naturally.
    uiLogin: json(a.uiLogin?.steps.map((st) => { const { action, ...rest } = st as { action?: string }; return { action, ...rest }; })),
    apiLogin: json(a.apiLogin), apiHeaders: json(a.apiHeaders),
  };
}

function parseJson(label: string, text: string): unknown {
  if (!text.trim()) return undefined;
  try { return JSON.parse(text); } catch (e) { throw new Error(`${label}: ${(e as Error).message}`); }
}

function EnvironmentEditor({ id, readOnly, onClose, onSaved }: { id: string | null; readOnly: boolean; onClose: () => void; onSaved: () => void }) {
  const { data, loading } = useLoad(() => (id ? api.environment(id) : Promise.resolve(null)), [id]);
  if (id && (loading || !data)) return <Modal title="Environment" onClose={onClose}><Spinner /></Modal>;
  return <EnvironmentForm env={data ?? null} readOnly={readOnly} onClose={onClose} onSaved={onSaved} />;
}

function EnvironmentForm({ env, readOnly, onClose, onSaved }: { env: Environment | null; readOnly: boolean; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(env?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(env?.base_url ?? 'http://localhost:4000');
  const [description, setDescription] = useState(env?.description ?? '');
  const [repoUrl, setRepoUrl] = useState(env?.repo_url ?? '');
  const [repoBranch, setRepoBranch] = useState(env?.repo_branch ?? '');
  const allVars: Var[] = env?.variables?.map((v) => ({ ...v, stored: v.isSecret, storedKey: v.key })) ?? [];
  const accountPrefixes = (env?.accounts ?? []).map((a) => `${a.name}.`);
  const [vars, setVars] = useState<Var[]>(allVars.filter((v) => !accountPrefixes.some((p) => v.key.startsWith(p))));
  const [accounts, setAccounts] = useState<AccountDraft[]>((env?.accounts ?? []).map((a) => toDraft(a, allVars)));
  const [error, setError] = useState<unknown>();
  const set = (i: number, patch: Partial<Var>) => setVars(vars.map((v, j) => (j === i ? { ...v, ...patch } : v)));

  const save = async () => {
    setError(undefined);
    // A stored secret left untouched is sent without a value so the server keeps the encrypted one
    // (looked up under its previous name when the variable or its account was renamed).
    const out = (v: Var, key: string) => {
      const keep = v.isSecret && v.stored && v.value === MASK;
      return { key, isSecret: v.isSecret, value: keep ? undefined : v.value, previousKey: keep && v.storedKey !== key ? v.storedKey : undefined };
    };
    try {
      const accountBodies = accounts.map((a) => {
        const label = `Account "${a.name || '(unnamed)'}"`;
        const steps = parseJson(`${label} - browser sign-in steps`, a.uiLogin);
        if (steps !== undefined && !Array.isArray(steps)) throw new Error(`${label} - browser sign-in steps must be a JSON array of steps`);
        return {
          name: a.name.trim(), description: a.description,
          uiLogin: steps ? { steps } : undefined,
          apiLogin: parseJson(`${label} - API sign-in request`, a.apiLogin),
          apiHeaders: parseJson(`${label} - API headers`, a.apiHeaders) ?? {},
        };
      });
      const body = {
        name, baseUrl, description, repoUrl: repoUrl.trim(), repoBranch: repoBranch.trim(), accounts: accountBodies,
        variables: [
          ...vars.filter((v) => v.key.trim()).map((v) => out(v, v.key.trim())),
          ...accounts.flatMap((a) => a.fields.filter((f) => f.key.trim()).map((f) => out(f, `${a.name.trim()}.${f.key.trim()}`))),
        ],
      };
      if (env) await api.updateEnvironment(env.id, body); else await api.createEnvironment(body);
      onSaved();
    } catch (e) { setError(e); }
  };

  return (
    <Modal wide title={env ? env.name : 'New environment'} onClose={onClose}
      footer={readOnly ? <button className="btn" onClick={onClose}>Close</button> : <><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={!name.trim()}>Save</button></>}>
      <div className="form-grid">
        <label className="field">Name<input value={name} onChange={(e) => setName(e.target.value)} disabled={readOnly} /></label>
        <label className="field">Base URL<input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={readOnly} /><span className="hint">Available as {'{{baseUrl}}'}; relative URLs resolve against it</span></label>
      </div>
      <label className="field">Description<input value={description} onChange={(e) => setDescription(e.target.value)} disabled={readOnly} /></label>
      <div className="form-grid">
        <label className="field">Repository URL
          <input value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} disabled={readOnly} placeholder="https://github.com/owner/repo" className="mono" />
          <span className="hint">Scanned by "Repo audit" test cases. Private repository: add a secret variable <code>GIT_TOKEN</code> below.</span></label>
        <label className="field">Branch
          <input value={repoBranch} onChange={(e) => setRepoBranch(e.target.value)} disabled={readOnly} placeholder="default branch" className="mono" /></label>
      </div>
      <div>
        <div className="row" style={{ marginBottom: 8 }}><h3>Variables</h3><span className="spacer" />
          {!readOnly && <button className="btn sm" onClick={() => setVars([...vars, { key: '', value: '', isSecret: false }])}><Icon name="plus" />Add variable</button>}</div>
        <div className="small muted" style={{ marginBottom: 8 }}>Secrets are encrypted at rest (AES-256-GCM), never returned by the API, and masked in logs and stored payloads. Set <code>DB_URL</code> to point database checks at your own database.</div>
        <table className="tbl"><thead><tr><th>Key</th><th>Value</th><th>Secret</th><th /></tr></thead>
          <tbody>{vars.map((v, i) => (
            <tr key={i}>
              <td><input value={v.key} onChange={(e) => set(i, { key: e.target.value })} disabled={readOnly} className="mono" aria-label="Key" /></td>
              <td><input type={v.isSecret ? 'password' : 'text'} value={v.value} placeholder={v.isSecret && v.stored ? 'unchanged' : ''} disabled={readOnly} aria-label="Value"
                onFocus={() => { if (v.isSecret && v.stored && v.value === MASK) set(i, { value: '' }); }}
                onBlur={() => { if (v.isSecret && v.stored && v.value === '') set(i, { value: MASK }); }}
                onChange={(e) => set(i, { value: e.target.value })} /></td>
              <td><input type="checkbox" checked={v.isSecret} disabled={readOnly} onChange={(e) => set(i, { isSecret: e.target.checked, stored: false, value: v.value === MASK ? '' : v.value })} aria-label="Secret" /></td>
              <td>{!readOnly && <button className="btn ghost sm danger" onClick={() => setVars(vars.filter((_, j) => j !== i))} aria-label="Remove"><Icon name="trash" /></button>}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <AccountsEditor accounts={accounts} setAccounts={setAccounts} readOnly={readOnly} />
      <ErrorBox error={error} />
    </Modal>
  );
}

function VarTable({ vars, setVars, readOnly, keyPlaceholder }: { vars: Var[]; setVars: (v: Var[]) => void; readOnly: boolean; keyPlaceholder?: string }) {
  const set = (i: number, patch: Partial<Var>) => setVars(vars.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  return (
    <table className="tbl"><thead><tr><th>Field</th><th>Value</th><th>Secret</th><th /></tr></thead>
      <tbody>{vars.map((v, i) => (
        <tr key={i}>
          <td><input value={v.key} placeholder={keyPlaceholder} onChange={(e) => set(i, { key: e.target.value })} disabled={readOnly} className="mono" aria-label="Field" /></td>
          <td><input type={v.isSecret ? 'password' : 'text'} value={v.value} placeholder={v.isSecret && v.stored ? 'unchanged' : ''} disabled={readOnly} aria-label="Value"
            onFocus={() => { if (v.isSecret && v.stored && v.value === MASK) set(i, { value: '' }); }}
            onBlur={() => { if (v.isSecret && v.stored && v.value === '') set(i, { value: MASK }); }}
            onChange={(e) => set(i, { value: e.target.value })} /></td>
          <td><input type="checkbox" checked={v.isSecret} disabled={readOnly} onChange={(e) => set(i, { isSecret: e.target.checked, stored: false, value: v.value === MASK ? '' : v.value })} aria-label="Secret" /></td>
          <td>{!readOnly && <button className="btn ghost sm danger" onClick={() => setVars(vars.filter((_, j) => j !== i))} aria-label="Remove"><Icon name="trash" /></button>}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

function AccountsEditor({ accounts, setAccounts, readOnly }: { accounts: AccountDraft[]; setAccounts: (a: AccountDraft[]) => void; readOnly: boolean }) {
  const set = (i: number, patch: Partial<AccountDraft>) => setAccounts(accounts.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  return (
    <div>
      <div className="row" style={{ marginBottom: 8 }}><h3>Accounts</h3><span className="spacer" />
        {!readOnly && <button className="btn sm" onClick={() => setAccounts([...accounts, { ...NEW_ACCOUNT, name: accounts.length ? '' : 'user' }])}><Icon name="plus" />Add account</button>}</div>
      <div className="small muted" style={{ marginBottom: 8 }}>
        One account per sign-in your app has (e.g. <code>patient</code>, <code>doctor</code>, <code>admin</code>). Each signs in <strong>once per run</strong> and the session is reused.
        Browser tests: <code>"loginAs": "patient"</code> (start signed in) or the step <code>{'{ "action": "login", "as": "patient" }'}</code>.
        API tests and hooks: <code>"as": "patient"</code>. Fields are available as <code>{'{{account.email}}'}</code> in sign-in steps and <code>{'{{patient.email}}'}</code> in tests;
        values may use built-ins such as <code>{'qa-{{$uuid}}@example.com'}</code>. Use an <code>extract</code> step to read a one-time code from the page.
      </div>
      <div className="stack">{accounts.map((a, i) => (
        <div className="card card-body stack" key={i}>
          <div className="row">
            <div className="form-grid" style={{ flex: 1 }}>
              <label className="field">Account name<input value={a.name} onChange={(e) => set(i, { name: e.target.value })} disabled={readOnly} className="mono" placeholder="patient" /></label>
              <label className="field">Description<input value={a.description} onChange={(e) => set(i, { description: e.target.value })} disabled={readOnly} /></label>
            </div>
            {!readOnly && <button className="btn ghost sm danger" onClick={() => setAccounts(accounts.filter((_, j) => j !== i))} aria-label="Remove account"><Icon name="trash" /></button>}
          </div>
          <div>
            <div className="row" style={{ marginBottom: 6 }}><strong className="small">Fields</strong><span className="spacer" />
              {!readOnly && <button className="btn sm" onClick={() => set(i, { fields: [...a.fields, { key: '', value: '', isSecret: false }] })}><Icon name="plus" />Add field</button>}</div>
            <VarTable vars={a.fields} setVars={(fields) => set(i, { fields })} readOnly={readOnly} keyPlaceholder="email" />
          </div>
          <label className="field">Browser sign-in steps (JSON array, optional)
            <textarea className="mono" rows={7} value={a.uiLogin} onChange={(e) => set(i, { uiLogin: e.target.value })} disabled={readOnly} spellCheck={false} />
            <span className="hint">Same steps as UI tests. They should end by waiting for something only a signed-in user sees.</span></label>
          <div className="form-grid">
            <label className="field">API sign-in request (JSON, optional)
              <textarea className="mono" rows={6} value={a.apiLogin} onChange={(e) => set(i, { apiLogin: e.target.value })} disabled={readOnly} spellCheck={false}
                placeholder={'{ "method": "POST", "url": "/api/login",\n  "body": { "email": "{{account.email}}", "password": "{{account.password}}" },\n  "extract": [{ "var": "token", "path": "token" }] }'} />
              <span className="hint">Extracted values become {'{{account.<var>}}'}. Session cookies: path <code>$cookie:&lt;name&gt;</code>; headers: <code>$header:&lt;name&gt;</code>.</span></label>
            <label className="field">Headers for API tests (JSON, optional)
              <textarea className="mono" rows={6} value={a.apiHeaders} onChange={(e) => set(i, { apiHeaders: e.target.value })} disabled={readOnly} spellCheck={false}
                placeholder={'{ "Authorization": "Bearer {{account.token}}" }'} />
              <span className="hint">e.g. <code>{'{ "Cookie": "sid={{account.sid}}" }'}</code></span></label>
          </div>
        </div>
      ))}</div>
      {!accounts.length && <div className="small muted">No accounts yet.</div>}
    </div>
  );
}
