import { useState } from 'react';
import { api, type Role } from '../api';
import { useAuth } from '../auth';
import { Empty, ErrorBox, Icon, Modal, timeAgo, useLoad, useToast } from '../components/ui';

const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', qa_engineer: 'QA Engineer', viewer: 'Viewer' };

export function SettingsPage() {
  const { isAdmin, user } = useAuth();
  return (
    <>
      <div className="page-head"><div><h1>Settings</h1><div className="sub">Access control, CI/CD integration and your account</div></div></div>
      <div className="stack">
        {isAdmin && <UsersCard />}
        {user?.role !== 'viewer' && <TokensCard />}
        <CiCard />
        <PasswordCard />
      </div>
    </>
  );
}

function UsersCard() {
  const { data, error, reload } = useLoad(() => api.users(), []);
  const { user: me } = useAuth();
  const [adding, setAdding] = useState(false);
  const toast = useToast();
  const changeRole = async (id: string, role: Role) => {
    try { await api.updateUser(id, { role }); toast('Role updated'); reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const remove = async (id: string, email: string) => {
    if (!window.confirm(`Delete user ${email}?`)) return;
    try { await api.deleteUser(id); reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  return (
    <div className="card">
      <div className="card-head"><h2>Users &amp; roles</h2><span className="spacer" /><button className="btn sm primary" onClick={() => setAdding(true)}><Icon name="plus" />Add user</button></div>
      <div className="card-body flush table-wrap">
        <ErrorBox error={error} />
        <table className="tbl">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th /></tr></thead>
          <tbody>{data?.map((u) => (
            <tr key={u.id}>
              <td>{u.name}</td><td className="muted">{u.email}</td>
              <td><select value={u.role} disabled={u.id === me?.id} onChange={(e) => changeRole(u.id, e.target.value as Role)} style={{ width: 160 }} aria-label="Role">
                {Object.entries(ROLE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></td>
              <td className="num">{u.id !== me?.id && <button className="btn ghost sm danger" onClick={() => remove(u.id, u.email)} aria-label="Delete"><Icon name="trash" /></button>}</td>
            </tr>
          ))}</tbody>
        </table>
        <div className="small muted" style={{ padding: '10px 16px' }}>
          <strong>Admin</strong>: everything incl. users &amp; environment deletion · <strong>QA Engineer</strong>: manage suites, cases, environments, runs, defects, own API tokens · <strong>Viewer</strong>: read-only
        </div>
      </div>
      {adding && <AddUser onClose={() => setAdding(false)} onAdded={() => { setAdding(false); reload(); }} />}
    </div>
  );
}

function AddUser({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [form, setForm] = useState({ name: '', email: '', role: 'qa_engineer' as Role, password: '' });
  const [error, setError] = useState<unknown>();
  const add = async () => { try { await api.createUser(form); onAdded(); } catch (e) { setError(e); } };
  return (
    <Modal title="Add user" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={add}>Add user</button></>}>
      <label className="field">Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
      <label className="field">Email<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
      <label className="field">Role<select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
        {Object.entries(ROLE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
      <label className="field">Initial password<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /><span className="hint">At least 8 characters</span></label>
      <ErrorBox error={error} />
    </Modal>
  );
}

function TokensCard() {
  const { data, reload } = useLoad(() => api.tokens(), []);
  const [name, setName] = useState('');
  const [created, setCreated] = useState<string | null>(null);
  const toast = useToast();
  const create = async () => {
    try { const t = await api.createToken(name || 'CI token'); setCreated(t.token); setName(''); reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const revoke = async (id: string) => { if (window.confirm('Revoke this token? Pipelines using it will stop working.')) { await api.deleteToken(id); reload(); } };
  return (
    <div className="card">
      <div className="card-head"><h2>API tokens</h2><span className="small muted">for CI pipelines and the <code>qa</code> CLI - a token acts with your role</span></div>
      <div className="card-body stack">
        <div className="row"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Token name, e.g. GitHub Actions" style={{ maxWidth: 320 }} />
          <button className="btn primary" onClick={create}><Icon name="plus" />Create token</button></div>
        {created && <div className="card card-body" style={{ background: 'var(--warn-soft)' }}>
          <strong>Copy your token now - it will not be shown again.</strong>
          <div className="row" style={{ marginTop: 8 }}><code style={{ wordBreak: 'break-all' }}>{created}</code>
            <button className="btn sm" onClick={() => { void navigator.clipboard.writeText(created); toast('Copied'); }}>Copy</button></div>
        </div>}
        {data?.length ? (
          <table className="tbl"><thead><tr><th>Name</th><th>Token</th><th>Owner</th><th>Last used</th><th /></tr></thead>
            <tbody>{data.map((t) => (
              <tr key={t.id}><td>{t.name}</td><td className="mono">{t.prefix}…</td><td className="muted">{t.owner}</td><td>{t.last_used_at ? timeAgo(t.last_used_at) : 'never'}</td>
                <td className="num"><button className="btn ghost sm danger" onClick={() => revoke(t.id)}>Revoke</button></td></tr>
            ))}</tbody></table>
        ) : <Empty>No tokens yet</Empty>}
      </div>
    </div>
  );
}

function CiCard() {
  const origin = window.location.origin;
  const curl = `curl -X POST ${origin}/api/ci/trigger \\
  -H "Authorization: Bearer $QA_API_TOKEN" -H "Content-Type: application/json" \\
  -d '{"categories":["backend","e2e"],"environment":"Local Demo","meta":{"commit":"'$GIT_SHA'"}}'`;
  const gha = `- name: Run QualityHub suites
  env:
    QA_SERVER_URL: ${origin}
    QA_API_TOKEN: \${{ secrets.QA_API_TOKEN }}
  run: node cli/qa.mjs run --category backend --category e2e --env "Local Demo" --junit qa-results.xml`;
  return (
    <div className="card">
      <div className="card-head"><h2>CI/CD integration</h2></div>
      <div className="card-body stack">
        <div className="small muted">Trigger runs from any pipeline. The CLI waits for completion, prints failures, writes JUnit XML and exits non-zero when a run fails. See <code>.github/workflows/qualityhub.yml</code>, <code>docs/ci/</code> for GitLab &amp; Jenkins.</div>
        <div><div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>Webhook (any CI)</div><pre>{curl}</pre></div>
        <div><div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>GitHub Actions step</div><pre>{gha}</pre></div>
      </div>
    </div>
  );
}

function PasswordCard() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<unknown>();
  const toast = useToast();
  const change = async () => {
    setError(undefined);
    try { await api.changePassword(current, next); setCurrent(''); setNext(''); toast('Password changed'); } catch (e) { setError(e); }
  };
  return (
    <div className="card">
      <div className="card-head"><h2>Change password</h2></div>
      <div className="card-body stack" style={{ maxWidth: 420 }}>
        <label className="field">Current password<input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" /></label>
        <label className="field">New password<input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /><span className="hint">At least 8 characters</span></label>
        <ErrorBox error={error} />
        <div><button className="btn primary" onClick={change} disabled={!current || next.length < 8}>Update password</button></div>
      </div>
    </div>
  );
}
