/**
 * DepartmentModal — create a department, or edit the one given.
 *
 * Mounted by DepartmentsTab only while open, so its fields always start from
 * the department being edited.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createDepartmentBody } from '@staff-scheduler/shared';
import type { Department, Employee, OrgUnit } from '../../types';
import type { CreateDepartmentData } from '../../services/departmentService';
import { useSaveDepartment } from '../../hooks/useDepartments';
import FormModal from '../../components/FormModal';
import PersonOptions from '../../components/PersonOptions';

interface Props {
  department?: Department;
  units: OrgUnit[];
  people: Employee[];
  onClose: () => void;
}

const toId = (value: string | number | undefined) => (value ? Number(value) : undefined);

const DepartmentModal: React.FC<Props> = ({ department, units, people, onClose }) => {
  const { t } = useTranslation();
  const save = useSaveDepartment(department?.id);
  // The server sends null, not nothing, for a field that is not set.
  const managerId = department?.managerId ?? undefined;
  const orgUnitId = department?.orgUnitId ?? undefined;
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<CreateDepartmentData>({
    resolver: zodResolver(createDepartmentBody),
    defaultValues: {
      name: department?.name ?? '',
      description: department?.description ?? '',
      managerId,
      orgUnitId,
    },
  });

  return (
    <FormModal
      title={department ? t('departments.edit', { name: department.name }) : t('departments.new')}
      error={save.error}
      isSaving={save.isPending}
      onSubmit={handleSubmit((values) => save.mutate(values, { onSuccess: onClose }))}
      onClose={onClose}
    >
      <div className="mb-3">
        <label htmlFor="department-name" className="form-label">{t('departments.name')}</label>
        <input
          id="department-name"
          className={`form-control${errors.name ? ' is-invalid' : ''}`}
          {...register('name')}
        />
        {errors.name && <div className="invalid-feedback">{errors.name.message}</div>}
      </div>
      <div className="mb-3">
        <label htmlFor="department-description" className="form-label">{t('departments.description')}</label>
        <textarea id="department-description" className="form-control" rows={2} {...register('description')} />
      </div>
      {/* The API can change a manager or unit but not clear one, so the empty
          choice is offered only while there is none. */}
      <div className="mb-3">
        <label htmlFor="department-manager" className="form-label">{t('departments.manager')}</label>
        <select id="department-manager" className="form-select" {...register('managerId', { setValueAs: toId })}>
          {managerId === undefined && <option value="">{t('departments.noManager')}</option>}
          <PersonOptions people={people} current={managerId} />
        </select>
      </div>
      <div className="mb-3">
        <label htmlFor="department-unit" className="form-label">{t('departments.orgUnit')}</label>
        <select id="department-unit" className="form-select" {...register('orgUnitId', { setValueAs: toId })}>
          {orgUnitId === undefined && <option value="">{t('departments.noOrgUnit')}</option>}
          {units.map((u) => (
            <option key={u.id} value={u.id}>{u.name}</option>
          ))}
        </select>
      </div>
    </FormModal>
  );
};

export default DepartmentModal;
