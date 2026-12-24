/**
 * ModulesSection — Settings tab for managing runtime feature modules.
 *
 * Shows whether each module is on and lets admins switch it (with optional
 * justification).
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useModulesQuery, useSetModuleEnabled } from '../../hooks/useModules';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';
import Modal from '../../components/Modal';
import ButtonSpinner from '../../components/ButtonSpinner';

interface PendingToggle {
  code: string;
  name: string;
  targetEnabled: boolean;
}

const ModulesSection: React.FC = () => {
  const { t } = useTranslation();
  const modulesQuery = useModulesQuery();
  const modules = modulesQuery.data ?? [];
  const loading = modulesQuery.isLoading;
  const { success, error: actionError, run, setSuccess } = useSettingsSectionSave();
  const error = modulesQuery.isError
    ? (modulesQuery.error as Error).message ?? t('settings.modules.loadFailed')
    : actionError;

  // Justification modal state
  const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
  const [justification, setJustification] = useState('');
  const setEnabled = useSetModuleEnabled();

  const requestToggle = (code: string, name: string, targetEnabled: boolean) => {
    setPendingToggle({ code, name, targetEnabled });
    setJustification('');
  };

  const confirmToggle = async () => {
    if (!pendingToggle) return;
    const { code, name, targetEnabled } = pendingToggle;
    const ok = await run(
      () => setEnabled.mutateAsync({ code, isEnabled: targetEnabled, justification: justification || undefined }),
      t(targetEnabled ? 'settings.modules.wasEnabled' : 'settings.modules.wasDisabled', { name }),
      t('settings.modules.updateFailed')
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
            <button type="button" className="btn-close" onClick={() => setSuccess(null)} aria-label={t('common.close')}></button>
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
              <i className="bi bi-toggles me-2" aria-hidden="true"></i>{t('settings.modules.title')}
            </h5>
          </div>
          <div className="card-body p-0">
            {loading ? (
              <div className="text-center py-4">
                <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>
                <span className="ms-2">{t('settings.modules.loading')}</span>
              </div>
            ) : (
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead className="table-light">
                    <tr>
                      <th scope="col">{t('settings.modules.module')}</th>
                      <th scope="col">{t('settings.modules.description')}</th>
                      <th scope="col" className="text-center">{t('settings.modules.status')}</th>
                      <th scope="col" className="text-center">{t('settings.modules.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modules.map((m) => {
                      const name = t(`settings.modules.names.${m.code}`, m.name);
                      return (
                        <tr key={m.code}>
                          <td>
                            <span className="fw-semibold">{name}</span>
                            <br />
                            <small className="text-muted font-monospace">{m.code}</small>
                          </td>
                          <td className="text-muted small">{t(`settings.modules.descriptions.${m.code}`, m.description ?? '')}</td>
                          <td className="text-center">
                            <span className={`badge ${m.isEnabled ? 'bg-success' : 'bg-secondary'}`}>
                              {m.isEnabled ? t('settings.modules.enabled') : t('settings.modules.disabled')}
                            </span>
                          </td>
                          <td className="text-center">
                            <button
                              className={`btn btn-sm ${m.isEnabled ? 'btn-outline-danger' : 'btn-outline-success'}`}
                              onClick={() => requestToggle(m.code, name, !m.isEnabled)}
                              aria-label={t(m.isEnabled ? 'settings.modules.disableModule' : 'settings.modules.enableModule', { name })}
                            >
                              {m.isEnabled ? (
                                <><i className="bi bi-toggle-off me-1" aria-hidden="true"></i>{t('settings.modules.disable')}</>
                              ) : (
                                <><i className="bi bi-toggle-on me-1" aria-hidden="true"></i>{t('settings.modules.enable')}</>
                              )}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Justification modal (inline) */}
        {pendingToggle && (
          <Modal
            title={t(pendingToggle.targetEnabled ? 'settings.modules.enableModule' : 'settings.modules.disableModule', { name: pendingToggle.name })}
            onClose={() => setPendingToggle(null)}
            busy={setEnabled.isPending}
          >
            <div className="modal-body">
              <label htmlFor="justificationInput" className="form-label">
                {t('settings.modules.reason')} <span className="text-muted">{t('settings.modules.optional')}</span>
              </label>
              <textarea
                id="justificationInput"
                className="form-control"
                rows={3}
                placeholder={t('settings.modules.reasonExample')}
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
                disabled={setEnabled.isPending}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className={`btn ${pendingToggle.targetEnabled ? 'btn-success' : 'btn-danger'}`}
                onClick={() => void confirmToggle()}
                disabled={setEnabled.isPending}
              >
                {setEnabled.isPending ? (
                  <><ButtonSpinner />{t('common.saving')}</>
                ) : (
                  pendingToggle.targetEnabled ? t('settings.modules.enable') : t('settings.modules.disable')
                )}
              </button>
            </div>
          </Modal>
        )}
      </div>
    </div>
  );
};

export default ModulesSection;
