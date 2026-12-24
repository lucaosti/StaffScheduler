/**
 * Kiosk device configuration — Settings tab for admins (#309).
 *
 * A kiosk device is a shared tablet that punches employees in/out by employee
 * id, authenticated by a per-device token rather than a user session (see
 * `backend/src/services/KioskService.ts`). The raw token is returned exactly
 * once, at creation — it cannot be recovered afterward, only revoked and
 * reissued as a new device — so this screen shows it in a one-time reveal
 * rather than in the device list.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDepartmentsQuery } from '../../hooks/useDepartments';
import { useKioskDevicesQuery, useKioskDeviceMutations } from '../../hooks/useKioskDevices';
import ConfirmModal from '../../components/ConfirmModal';
import QueryState from '../../components/QueryState';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';
import type { KioskDevice } from '../../types';

const KioskDevicesSection: React.FC = () => {
  const { t } = useTranslation();
  const departmentsQuery = useDepartmentsQuery();
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const devicesQuery = useKioskDevicesQuery(departmentId);
  const { create, remove } = useKioskDeviceMutations(departmentId);

  const [newName, setNewName] = useState('');
  // No success banner here — the one-time token reveal (issuedToken) and the
  // list re-rendering are the confirmation; `run`'s success path is unused,
  // only its error handling is.
  const { error, setError, run } = useSettingsSectionSave();
  const [confirmRevokeId, setConfirmRevokeId] = useState<number | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ name: string; token: string } | null>(null);

  const departments = departmentsQuery.data ?? [];
  const devices = devicesQuery.data ?? [];

  const handleCreate = async () => {
    if (!newName.trim()) {
      setError(t('settings.kiosk.nameRequired'));
      return;
    }
    let created: Awaited<ReturnType<typeof create.mutateAsync>> | undefined;
    const ok = await run(
      async () => { created = await create.mutateAsync({ name: newName.trim() }); },
      '',
      t('settings.kiosk.createFailed')
    );
    if (ok) {
      if (created) setIssuedToken({ name: created.name, token: created.token });
      setNewName('');
    }
  };

  const handleRevoke = async () => {
    if (confirmRevokeId === null) return;
    await run(() => remove.mutateAsync(confirmRevokeId), '', t('settings.kiosk.revokeFailed'));
    setConfirmRevokeId(null);
  };

  return (
    <div className="row">
      <div className="col-lg-8">
        <div className="card">
          <div className="card-header">
            <h5 className="mb-0">{t('settings.kiosk.devices')}</h5>
          </div>
          <div className="card-body">
            <p className="text-muted small">
              {t('settings.kiosk.devicesHelp')}
            </p>
            <p className="text-muted small">
              {t('settings.kiosk.tabletHelp')} <a href="/kiosk">{`${window.location.origin}/kiosk`}</a>
            </p>

            <div className="mb-3">
              <label htmlFor="kiosk-department" className="form-label">{t('settings.kiosk.department')}</label>
              <select
                id="kiosk-department"
                className="form-select"
                value={departmentId ?? ''}
                onChange={(e) => {
                  setDepartmentId(e.target.value ? Number(e.target.value) : null);
                  setError(null);
                  setIssuedToken(null);
                }}
              >
                <option value="">{t('settings.kiosk.selectDepartment')}</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </div>

            {error && (
              <div className="alert alert-danger" role="alert">
                <i className="bi bi-exclamation-triangle me-2" aria-hidden="true"></i>{error}
              </div>
            )}

            {issuedToken && (
              <div className="alert alert-success" role="alert">
                {t('settings.kiosk.created', { name: issuedToken.name })}
                <div className="input-group mt-2">
                  <input
                    className="form-control font-monospace"
                    aria-label={t('kiosk.deviceTokenPlaceholder')}
                    readOnly
                    value={issuedToken.token}
                  />
                  <button
                    type="button"
                    className="btn btn-outline-secondary"
                    onClick={() => navigator.clipboard.writeText(issuedToken.token)}
                  >
                    {t('settings.kiosk.copy')}
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-link"
                  onClick={() => setIssuedToken(null)}
                >
                  {t('common.close')}
                </button>
              </div>
            )}

            {departmentId !== null && (
              <>
                <label htmlFor="kiosk-device-name" className="form-label">{t('settings.kiosk.deviceName')}</label>
                <div className="input-group mb-3">
                  <input
                    id="kiosk-device-name"
                    className="form-control"
                    placeholder={t('settings.kiosk.deviceNameExample')}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  <button className="btn btn-primary" onClick={handleCreate} disabled={create.isPending}>
                    <i className="bi bi-plus-lg me-1" aria-hidden="true"></i>{t('settings.kiosk.addDevice')}
                  </button>
                </div>

                <QueryState
                  isLoading={devicesQuery.isLoading}
                  isError={devicesQuery.isError}
                  error={devicesQuery.error}
                  onRetry={() => devicesQuery.refetch()}
                  isEmpty={devices.length === 0}
                  empty={<div className="text-muted text-center py-3">{t('settings.kiosk.noDevices')}</div>}
                >
                  <table className="table table-sm">
                    <thead>
                      <tr>
                        <th scope="col">{t('settings.kiosk.name')}</th>
                        <th scope="col">{t('settings.kiosk.status')}</th>
                        <th scope="col">{t('settings.kiosk.lastUsed')}</th>
                        <th scope="col" className="text-end">{t('settings.kiosk.actions')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {devices.map((device: KioskDevice) => (
                        <tr key={device.id}>
                          <td>{device.name}</td>
                          <td>
                            <span className={`badge ${device.isActive ? 'bg-success' : 'bg-secondary'}`}>
                              {device.isActive ? t('settings.kiosk.active') : t('settings.kiosk.revoked')}
                            </span>
                          </td>
                          <td>{device.lastUsedAt ? new Date(device.lastUsedAt).toLocaleString() : t('settings.kiosk.never')}</td>
                          <td className="text-end">
                            <button
                              className="btn btn-sm btn-outline-danger"
                              onClick={() => setConfirmRevokeId(device.id)}
                              disabled={!device.isActive}
                            >
                              {t('settings.kiosk.revoke')}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </QueryState>
              </>
            )}
          </div>
        </div>
      </div>

      <ConfirmModal
        show={confirmRevokeId !== null}
        title={t('settings.kiosk.revokeTitle')}
        message={t('settings.kiosk.revokeMessage')}
        confirmLabel={t('settings.kiosk.revoke')}
        cancelLabel={t('common.cancel')}
        onConfirm={handleRevoke}
        onCancel={() => setConfirmRevokeId(null)}
      />
    </div>
  );
};

export default KioskDevicesSection;
