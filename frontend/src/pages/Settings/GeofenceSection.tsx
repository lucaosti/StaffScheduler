/**
 * Geofence configuration — Settings tab for admins (#308).
 *
 * A fence's polygon is entered as a plain list of {lat, lng} rows rather than
 * drawn on a map: this project has consistently preferred a small amount of
 * owned code over a new dependency (see the CSV export, the rate limiter, and
 * #549's reasoning for XLSX), and a mapping library is exactly that kind of
 * dependency decision. Coordinates can be typed or pasted from any map
 * application's "copy coordinates" feature. A draw-on-a-map editor is a
 * reasonable future enhancement, not a blocker for the feature working.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDepartmentsQuery } from '../../hooks/useDepartments';
import { useGeofencesQuery, useGeofenceMutations } from '../../hooks/useGeofences';
import ConfirmModal from '../../components/ConfirmModal';
import QueryState from '../../components/QueryState';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';
import type { Geofence, GeoPoint } from '../../types';

interface DraftPoint {
  lat: string;
  lng: string;
}

interface Draft {
  name: string;
  points: DraftPoint[];
  isActive: boolean;
}

const emptyDraft = (): Draft => ({
  name: '',
  points: [{ lat: '', lng: '' }, { lat: '', lng: '' }, { lat: '', lng: '' }],
  isActive: true,
});

const toDraft = (fence: Geofence): Draft => ({
  name: fence.name,
  points: fence.polygon.map((p) => ({ lat: String(p.lat), lng: String(p.lng) })),
  isActive: fence.isActive,
});

/** `null` for a row that isn't a valid coordinate yet — the caller filters these before submit. */
const parsePoint = (p: DraftPoint): GeoPoint | null => {
  const lat = Number(p.lat);
  const lng = Number(p.lng);
  if (p.lat.trim() === '' || p.lng.trim() === '' || Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return { lat, lng };
};

const GeofenceSection: React.FC = () => {
  const { t } = useTranslation();
  const departmentsQuery = useDepartmentsQuery();
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const geofencesQuery = useGeofencesQuery(departmentId);
  const { create, update, remove } = useGeofenceMutations(departmentId);

  const [editing, setEditing] = useState<{ id: number | null; draft: Draft } | null>(null);
  // No success banner here — the list re-rendering with the new/changed row
  // is the confirmation; `run`'s success path is unused, only its error
  // handling is (see handleSave / handleDelete below).
  const { error, setError, run } = useSettingsSectionSave();
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const departments = departmentsQuery.data ?? [];
  const geofences = geofencesQuery.data ?? [];

  const startCreate = () => {
    setError(null);
    setEditing({ id: null, draft: emptyDraft() });
  };

  const startEdit = (fence: Geofence) => {
    setError(null);
    setEditing({ id: fence.id, draft: toDraft(fence) });
  };

  const updatePoint = (index: number, field: 'lat' | 'lng', value: string) => {
    if (!editing) return;
    const points = editing.draft.points.map((p, i) => (i === index ? { ...p, [field]: value } : p));
    setEditing({ ...editing, draft: { ...editing.draft, points } });
  };

  const addPoint = () => {
    if (!editing) return;
    setEditing({ ...editing, draft: { ...editing.draft, points: [...editing.draft.points, { lat: '', lng: '' }] } });
  };

  const removePoint = (index: number) => {
    if (!editing) return;
    setEditing({ ...editing, draft: { ...editing.draft, points: editing.draft.points.filter((_, i) => i !== index) } });
  };

  const handleSave = async () => {
    if (!editing) return;
    setError(null);

    const polygon = editing.draft.points.map(parsePoint).filter((p): p is GeoPoint => p !== null);
    if (!editing.draft.name.trim()) {
      setError(t('settings.kiosk.nameRequired'));
      return;
    }
    if (polygon.length < 3) {
      setError(t('settings.kiosk.pointsRequired'));
      return;
    }

    const ok = await run(
      () =>
        editing.id === null
          ? create.mutateAsync({ name: editing.draft.name, polygon, isActive: editing.draft.isActive })
          : update.mutateAsync({ id: editing.id, data: { name: editing.draft.name, polygon, isActive: editing.draft.isActive } }),
      '',
      t('settings.kiosk.geofenceSaveFailed')
    );
    if (ok) setEditing(null);
  };

  const handleDelete = async () => {
    if (confirmDeleteId === null) return;
    await run(() => remove.mutateAsync(confirmDeleteId), '', t('settings.kiosk.geofenceDeleteFailed'));
    setConfirmDeleteId(null);
  };

  return (
    <div className="row">
      <div className="col-lg-8">
        <div className="card">
          <div className="card-header d-flex justify-content-between align-items-center">
            <h5 className="mb-0">{t('settings.kiosk.geofencesTitle')}</h5>
            {departmentId !== null && (
              <button className="btn btn-sm btn-primary" onClick={startCreate}>
                <i className="bi bi-plus-lg me-1" aria-hidden="true"></i>{t('settings.kiosk.newGeofence')}
              </button>
            )}
          </div>
          <div className="card-body">
            <p className="text-muted small">
              {t('settings.kiosk.geofencesHelp')}
            </p>

            <div className="mb-3">
              <label htmlFor="geofence-department" className="form-label">{t('settings.kiosk.department')}</label>
              <select
                id="geofence-department"
                className="form-select"
                value={departmentId ?? ''}
                onChange={(e) => {
                  setDepartmentId(e.target.value ? Number(e.target.value) : null);
                  setEditing(null);
                  setError(null);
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

            {departmentId !== null && (
              <QueryState
                isLoading={geofencesQuery.isLoading}
                isError={geofencesQuery.isError}
                error={geofencesQuery.error}
                onRetry={() => geofencesQuery.refetch()}
                isEmpty={geofences.length === 0}
                empty={<div className="text-muted text-center py-3">{t('settings.kiosk.noGeofences')}</div>}
              >
                <table className="table table-sm">
                  <thead>
                    <tr>
                      <th scope="col">{t('settings.kiosk.name')}</th>
                      <th scope="col">{t('settings.kiosk.points')}</th>
                      <th scope="col">{t('settings.kiosk.status')}</th>
                      <th scope="col" className="text-end">{t('settings.kiosk.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {geofences.map((fence) => (
                      <tr key={fence.id}>
                        <td>{fence.name}</td>
                        <td>{fence.polygon.length}</td>
                        <td>
                          <span className={`badge ${fence.isActive ? 'bg-success' : 'bg-secondary'}`}>
                            {fence.isActive ? t('settings.kiosk.active') : t('settings.kiosk.inactive')}
                          </span>
                        </td>
                        <td className="text-end">
                          <button className="btn btn-sm btn-outline-secondary me-1" onClick={() => startEdit(fence)}>
                            {t('common.edit')}
                          </button>
                          <button className="btn btn-sm btn-outline-danger" onClick={() => setConfirmDeleteId(fence.id)}>
                            {t('common.delete')}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </QueryState>
            )}

            {editing && (
              <div className="border rounded p-3 mt-3">
                <h6>{editing.id === null ? t('settings.kiosk.newGeofence') : t('settings.kiosk.editGeofence')}</h6>
                <div className="mb-2">
                  <label htmlFor="geofence-name" className="form-label">{t('settings.kiosk.name')}</label>
                  <input
                    id="geofence-name"
                    className="form-control"
                    value={editing.draft.name}
                    onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, name: e.target.value } })}
                  />
                </div>
                <div className="form-check mb-2">
                  <input
                    className="form-check-input"
                    type="checkbox"
                    id="geofence-active"
                    checked={editing.draft.isActive}
                    onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, isActive: e.target.checked } })}
                  />
                  <label className="form-check-label" htmlFor="geofence-active">{t('settings.kiosk.active')}</label>
                </div>

                <p className="form-label">{t('settings.kiosk.boundary')}</p>
                {editing.draft.points.map((point, index) => (
                  <div className="input-group mb-1" key={index}>
                    <input
                      className="form-control"
                      aria-label={t('settings.kiosk.latitudeOf', { number: index + 1 })}
                      placeholder={t('settings.kiosk.latitude')}
                      value={point.lat}
                      onChange={(e) => updatePoint(index, 'lat', e.target.value)}
                    />
                    <input
                      className="form-control"
                      aria-label={t('settings.kiosk.longitudeOf', { number: index + 1 })}
                      placeholder={t('settings.kiosk.longitude')}
                      value={point.lng}
                      onChange={(e) => updatePoint(index, 'lng', e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-outline-secondary"
                      onClick={() => removePoint(index)}
                      disabled={editing.draft.points.length <= 3}
                      aria-label={t('settings.kiosk.removePoint', { number: index + 1 })}
                    >
                      <i className="bi bi-x" aria-hidden="true"></i>
                    </button>
                  </div>
                ))}
                <button type="button" className="btn btn-sm btn-outline-secondary mb-3" onClick={addPoint}>
                  <i className="bi bi-plus-lg me-1" aria-hidden="true"></i>{t('settings.kiosk.addPoint')}
                </button>

                <div>
                  <button
                    className="btn btn-primary me-2"
                    onClick={handleSave}
                    disabled={create.isPending || update.isPending}
                  >
                    {t('common.save')}
                  </button>
                  <button className="btn btn-outline-secondary" onClick={() => setEditing(null)}>
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <ConfirmModal
        show={confirmDeleteId !== null}
        title={t('settings.kiosk.deleteGeofence')}
        message={t('settings.kiosk.deleteGeofenceMessage')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDeleteId(null)}
      />
    </div>
  );
};

export default GeofenceSection;
