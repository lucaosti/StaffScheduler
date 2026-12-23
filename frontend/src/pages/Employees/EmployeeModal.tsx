/**
 * EmployeeModal — create/edit employee form.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Department, Employee } from '../../types';
import type { CreateEmployeeData, UpdateEmployeeData } from '../../services/employeeService';

interface Props {
  editingEmployee: Employee | null;
  departments: Department[];
  onClose: () => void;
  onSubmit: (data: CreateEmployeeData | UpdateEmployeeData) => void;
}

const EmployeeModal: React.FC<Props> = ({ editingEmployee, departments, onClose, onSubmit }) => {
  const { t } = useTranslation();
  // The form edits the primary department; any others are sent back unchanged.
  const [primaryDepartmentId, ...otherDepartmentIds] = editingEmployee?.departmentIds ?? [];
  const [departmentId, setDepartmentId] = useState<number | undefined>(primaryDepartmentId);

  return (
    <div className="modal show d-block" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
      <div className="modal-dialog modal-lg">
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title">
              {editingEmployee ? t('employees.modal.editTitle') : t('employees.modal.addTitle')}
            </h5>
            <button type="button" className="btn-close" onClick={onClose}></button>
          </div>
          <div className="modal-body">
            <form onSubmit={(e) => {
              e.preventDefault();
              const formData = new FormData(e.currentTarget);

              const text = (name: string) => formData.get(name) as string;
              const required = {
                employeeId: text('employeeId'),
                firstName: text('firstName'),
                lastName: text('lastName'),
                email: text('email'),
              };
              const phone = text('phone');
              const position = text('position');
              const hourlyRate = text('hourlyRate') ? Number(text('hourlyRate')) : undefined;

              if (!editingEmployee) {
                onSubmit({
                  ...required,
                  password: text('password'),
                  phone: phone || undefined,
                  position: position || undefined,
                  hourlyRate,
                  departmentIds: departmentId ? [departmentId] : undefined,
                });
                return;
              }
              // null clears a stored value; an absent field is left as it is.
              onSubmit({
                ...required,
                phone: phone || null,
                position: position || null,
                hourlyRate: hourlyRate ?? null,
                departmentIds: departmentId === primaryDepartmentId
                  ? undefined
                  : Array.from(new Set([...(departmentId ? [departmentId] : []), ...otherDepartmentIds])),
              });
            }}>
              <div className="row">
                <div className="col-md-6 mb-3">
                  <label htmlFor="employeeId" className="form-label">{t('employees.form.employeeId')}</label>
                  <input
                    type="text"
                    className="form-control"
                    id="employeeId"
                    name="employeeId"
                    defaultValue={editingEmployee?.employeeId || ''}
                    required
                  />
                </div>
                <div className="col-md-6 mb-3">
                  <label htmlFor="email" className="form-label">{t('employees.form.email')}</label>
                  <input
                    type="email"
                    className="form-control"
                    id="email"
                    name="email"
                    defaultValue={editingEmployee?.email || ''}
                    required
                  />
                </div>
              </div>

              {/*
                POST /employees validates against the shared createUserBody
                schema, which requires a password of at least 8 characters.
                The form did not collect one, so every creation from the UI
                was rejected with a 400 — invisible because the frontend
                payload type did not declare the field either. Editing a
                profile does not reset the password, so this is shown and
                required only when creating.
              */}
              {!editingEmployee && (
                <div className="row">
                  <div className="col-md-6 mb-3">
                    <label htmlFor="password" className="form-label">{t('employees.form.initialPassword')}</label>
                    <input
                      type="password"
                      className="form-control"
                      id="password"
                      name="password"
                      minLength={8}
                      autoComplete="new-password"
                      required
                    />
                    <div className="form-text">{t('employees.form.passwordHelp')}</div>
                  </div>
                </div>
              )}

              <div className="row">
                <div className="col-md-6 mb-3">
                  <label htmlFor="firstName" className="form-label">{t('employees.form.firstName')}</label>
                  <input
                    type="text"
                    className="form-control"
                    id="firstName"
                    name="firstName"
                    defaultValue={editingEmployee?.firstName || ''}
                    required
                  />
                </div>
                <div className="col-md-6 mb-3">
                  <label htmlFor="lastName" className="form-label">{t('employees.form.lastName')}</label>
                  <input
                    type="text"
                    className="form-control"
                    id="lastName"
                    name="lastName"
                    defaultValue={editingEmployee?.lastName || ''}
                    required
                  />
                </div>
              </div>

              <div className="row">
                <div className="col-md-6 mb-3">
                  <label htmlFor="phone" className="form-label">{t('employees.form.phone')}</label>
                  <input
                    type="tel"
                    className="form-control"
                    id="phone"
                    name="phone"
                    defaultValue={editingEmployee?.phone || ''}
                  />
                </div>
                <div className="col-md-6 mb-3">
                  <label htmlFor="departmentId" className="form-label">{t('employees.form.department')}</label>
                  <select
                    className="form-select"
                    id="departmentId"
                    value={departmentId ?? ''}
                    onChange={(e) => setDepartmentId(Number(e.target.value) || undefined)}
                  >
                    <option value="">{t('employees.form.noneOption')}</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="row">
                <div className="col-md-6 mb-3">
                  <label htmlFor="position" className="form-label">{t('employees.form.position')}</label>
                  <input
                    type="text"
                    className="form-control"
                    id="position"
                    name="position"
                    defaultValue={editingEmployee?.position || ''}
                    placeholder={t('employees.form.positionPlaceholder')}
                  />
                </div>
                <div className="col-md-6 mb-3">
                  <label htmlFor="hourlyRate" className="form-label">{t('employees.form.hourlyRate')}</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    className="form-control"
                    id="hourlyRate"
                    name="hourlyRate"
                    defaultValue={editingEmployee?.hourlyRate ?? ''}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={onClose}>
                  {t('common.cancel')}
                </button>
                <button type="submit" className="btn btn-primary">
                  {editingEmployee ? t('employees.modal.update') : t('employees.modal.create')}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};

export default EmployeeModal;
