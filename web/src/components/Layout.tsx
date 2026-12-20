import { useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth';
import { useRealtimeStatus } from '../realtime';
import { Icon, type IconName } from './ui';

const NAV: { to: string; label: string; icon: IconName }[] = [
  { to: '/', label: 'Dashboard', icon: 'dashboard' },
  { to: '/suites', label: 'Test suites', icon: 'layers' },
  { to: '/runs', label: 'Runs', icon: 'play' },
  { to: '/defects', label: 'Defects', icon: 'bug' },
  { to: '/environments', label: 'Environments', icon: 'globe' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];
const ROLE_LABEL = { admin: 'Admin', qa_engineer: 'QA Engineer', viewer: 'Viewer' } as const;

export function Layout() {
  const { user, logout } = useAuth();
  const live = useRealtimeStatus();
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const [lastPath, setLastPath] = useState(location.pathname);
  if (lastPath !== location.pathname) { setLastPath(location.pathname); setOpen(false); }

  return (
    <div className="shell">
      <div className="mobile-bar">
        <button className="btn ghost sm" onClick={() => setOpen(true)} aria-label="Open navigation"><Icon name="menu" /></button>
        <strong>QualityHub</strong>
      </div>
      <aside className={`sidebar${open ? ' open' : ''}`}>
        <div className="brand"><span className="brand-mark"><Icon name="check" size={18} /></span>QualityHub</div>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <Icon name={n.icon} />{n.label}
          </NavLink>
        ))}
        <div className="sidebar-foot">
          <div className="row small muted" title={live ? 'Live updates connected' : 'Live updates disconnected - reconnecting'}>
            <span className={`live-dot${live ? ' on' : ''}`} />{live ? 'Live' : 'Offline'}
          </div>
          <div>
            <div style={{ fontWeight: 600 }}>{user?.name}</div>
            <div className="small muted">{user?.email}</div>
            <span className="tag" style={{ marginTop: 4 }}>{user ? ROLE_LABEL[user.role] : ''}</span>
          </div>
          <button className="btn sm" onClick={logout}><Icon name="logout" />Sign out</button>
        </div>
      </aside>
      {open && <div className="modal-backdrop" style={{ zIndex: 45, background: 'rgba(0,0,0,.25)' }} onClick={() => setOpen(false)} />}
      <main className="main"><Outlet /></main>
    </div>
  );
}
