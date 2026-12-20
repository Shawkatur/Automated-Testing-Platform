import { useState, type FormEvent } from 'react';
import { useAuth } from '../auth';
import { ErrorBox, Icon } from '../components/ui';

export function LoginPage() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try { await login(email, password); } catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap">
      <form className="card login-card stack" onSubmit={submit}>
        <div className="brand" style={{ padding: 0 }}><span className="brand-mark"><Icon name="check" size={18} /></span>QualityHub</div>
        <div>
          <h1>Sign in</h1>
          <p className="muted" style={{ margin: '4px 0 0' }}>Software quality testing &amp; management</p>
        </div>
        <label className="field">Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus /></label>
        <label className="field">Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></label>
        <ErrorBox error={error} />
        <button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <details className="small muted">
          <summary>Demo accounts</summary>
          <div style={{ marginTop: 6 }}>admin@qualityhub.local / admin123 (Admin)<br />qa@qualityhub.local / qa123456 (QA Engineer)<br />viewer@qualityhub.local / viewer123 (Viewer)</div>
        </details>
      </form>
    </div>
  );
}
