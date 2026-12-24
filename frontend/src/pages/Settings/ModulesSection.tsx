/**
 * ModulesSection — Settings tab for managing runtime feature modules.
 *
 * Shows whether each module is on and lets admins switch it (with optional
 * justification).
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useModulesQuery, useSetModuleEnabled } from '../../hooks/useModules';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';
import ButtonSpinner from '../../components/ButtonSpinner';

interface PendingToggle {
  code: string;
  targetEnabled: boolean;
}

const ModulesSection: React.FC = () => {
  const modulesQuery = useModulesQuery();
  const modules = modulesQuery.data ?? [];
  const loading = modulesQuery.isLoading;
  const { success, error: actionError, run, setSuccess } = useSettingsSectionSave();
  const error = modulesQuery.isError
    ? (modulesQuery.error as Error).message ?? 'Failed to load modules.'
    : actionError;

  // Justification modal state
  const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
  const [justification, setJustification] = useState('');
  const setEnabled = useSetModuleEnabled();

  const requestToggle = (code: string, targetEnabled: boolean) => {
    setPendingToggle({ code, targetEnabled });
    setJustification('');
  };

  const confirmToggle = async () => {
    if (!pendingToggle) return;
    const { code, targetEnabled } = pendingToggle;
    const ok = await run(
      () => setEnabled.mutateAsync({ code, isEnabled: targetEnabled, justification: justification || undefined }),
      `Module '${code}' ${targetEnabled ? 'enabled' : 'disabled'}.`,
      'Failed to update module.'
    );
    if (ok) setPendingToggle(null);
  };

  return (
    <div className="row">
      <div className="col-lg-10">
        {success && (
          <div className="alert alert-success alert-dismissible" role="status">
            <i className="bi bi-check-circle me-2" aria-hidden="true"></i>
            {success}
            <button type="button" className="btn-close" onClick={() => setSuccess(null)} aria-label="Close"></button>
          </div>
        )}
        {error && (
          <div className="alert alert-danger" role="alert">
            <i className="bi bi-exclamation-triangle me-2" aria-hidden="true"></i>
            {error}
          </div>
        )}

        <div className="card">
          <div className="card-header d-flex align-items-center justify-content-between">
            <h5 className="mb-0">
              <i className="bi bi-toggles me-2" aria-hidden="true"></i>Modules
            </h5>
          </div>
          <div className="card-body p-0">
            {loading ? (
              <div className="text-center py-4">
                <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>
                <span className="ms-2">Loading modules…</span>
              </div>
            ) : (
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead className="table-light">
                    <tr>
                      <th scope="col">Module</th>
                      <th scope="col">Description</th>
                      <th scope="col" className="text-center">Status</th>
                      <th scope="col" className="text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modules.map((m) => (
                      <tr key={m.code}>
                        <td>
                          <span className="fw-semibold">{m.name}</span>
                          <br />
                          <small className="text-muted font-monospace">{m.code}</small>
                        </td>
                        <td className="text-muted small">{m.description ?? '—'}</td>
                        <td className="text-center">
                          <span className={`badge ${m.isEnabled ? 'bg-success' : 'bg-secondary'}`}>
                            {m.isEnabled ? 'Enabled' : 'Disabled'}
                          </span>
                        </td>
                        <td className="text-center">
                          <button
                            className={`btn btn-sm ${m.isEnabled ? 'btn-outline-danger' : 'btn-outline-success'}`}
                            onClick={() => requestToggle(m.code, !m.isEnabled)}
                            aria-label={`${m.isEnabled ? 'Disable' : 'Enable'} module ${m.name}`}
                          >
                            {m.isEnabled ? (
                              <><i className="bi bi-toggle-off me-1" aria-hidden="true"></i>Disable</>
                            ) : (
                              <><i className="bi bi-toggle-on me-1" aria-hidden="true"></i>Enable</>
                            )}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Justification modal (inline) */}
        {pendingToggle && (
          <div
            className="modal d-block"
            role="dialog"
            aria-modal="true"
            aria-labelledby="justificationModalLabel"
          >
            <div className="modal-dialog">
              <div className="modal-content">
                <div className="modal-header">
                  <h5 className="modal-title" id="justificationModalLabel">
                    {pendingToggle.targetEnabled ? 'Enable' : 'Disable'} module &quot;{pendingToggle.code}&quot;
                  </h5>
                  <button
                    type="button"
                    className="btn-close"
                    onClick={() => setPendingToggle(null)}
                    aria-label="Close dialog"
                  ></button>
                </div>
                <div className="modal-body">
                  <label htmlFor="justificationInput" className="form-label">
                    Justification <span className="text-muted">(optional)</span>
                  </label>
                  <textarea
                    id="justificationInput"
                    className="form-control"
                    rows={3}
                    placeholder="Reason for this change…"
                    value={justification}
                    onChange={(e) => setJustification(e.target.value)}
                    maxLength={1000}
                  />
                </div>
                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setPendingToggle(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className={`btn ${pendingToggle.targetEnabled ? 'btn-success' : 'btn-danger'}`}
                    onClick={() => void confirmToggle()}
                    disabled={setEnabled.isPending}
                  >
                    {setEnabled.isPending ? (
                      <><ButtonSpinner />Saving…</>
                    ) : (
                      pendingToggle.targetEnabled ? 'Enable' : 'Disable'
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ModulesSection;
