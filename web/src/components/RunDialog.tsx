import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type Suite } from '../api';
import { ErrorBox, Modal, useLoad } from './ui';

/** Pick an environment and start a run of a suite. */
export function RunDialog({ suite, onClose }: { suite: Pick<Suite, 'id' | 'name'> & Partial<Pick<Suite, 'config'>>; onClose: () => void }) {
  const { data: envs } = useLoad(() => api.environments(), []);
  const [envId, setEnvId] = useState('');
  const defaultId = envs?.some((e) => e.id === suite.config?.environmentId) ? suite.config!.environmentId! : envs?.[0]?.id;
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const selected = envId || defaultId || '';
  const selectedEnv = envs?.find((e) => e.id === selected);

  const start = async () => {
    setBusy(true);
    try {
      const run = await api.runSuite(suite.id, selected || null);
      navigate(`/runs/${run.id}`);
    } catch (e) { setError(e); setBusy(false); }
  };

  return (
    <Modal title={`Run "${suite.name}"`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={start} disabled={busy || !envs}>{busy ? 'Starting…' : selectedEnv ? `Start run on "${selectedEnv.name}"` : 'Start run'}</button></>}>
      <label className="field">Environment
        <select value={selected} onChange={(e) => setEnvId(e.target.value)}>
          {envs?.map((e) => <option key={e.id} value={e.id}>{e.name} - {e.base_url}{e.id === suite.config?.environmentId ? ' (suite default)' : ''}</option>)}
          {envs && !envs.length && <option value="">(no environments - relative URLs will fail)</option>}
        </select>
        {selectedEnv && <span className="hint">Tests will run against <b>{selectedEnv.base_url}</b>{selectedEnv.repo_url ? <> · repository {selectedEnv.repo_url}</> : null}</span>}
        <span className="hint">Variables and secrets of the environment are injected as {'{{name}}'} placeholders.</span>
      </label>
      <ErrorBox error={error} />
    </Modal>
  );
}
