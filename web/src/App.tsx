import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth';
import { Layout } from './components/Layout';
import { Spinner, ToastProvider } from './components/ui';
import { DashboardPage } from './pages/Dashboard';
import { DefectsPage } from './pages/Defects';
import { EnvironmentsPage } from './pages/Environments';
import { LoginPage } from './pages/Login';
import { RunDetailPage } from './pages/RunDetail';
import { RunsPage } from './pages/Runs';
import { SettingsPage } from './pages/Settings';
import { SuiteDetailPage } from './pages/SuiteDetail';
import { SuitesPage } from './pages/Suites';

function Routed() {
  const { user, loading } = useAuth();
  if (loading) return <div className="login-wrap"><Spinner /></div>;
  if (!user) return <LoginPage />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<DashboardPage />} />
        <Route path="suites" element={<SuitesPage />} />
        <Route path="suites/:id" element={<SuiteDetailPage />} />
        <Route path="runs" element={<RunsPage />} />
        <Route path="runs/:id" element={<RunDetailPage />} />
        <Route path="defects" element={<DefectsPage />} />
        <Route path="environments" element={<EnvironmentsPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <Routed />
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
