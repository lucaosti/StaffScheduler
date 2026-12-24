/**
 * UnitModal — create an org unit, or edit the one given.
 *
 * Mounted by OrgTree only while open, so its fields always start from the unit
 * being edited.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { createOrgUnitBody } from '@staff-scheduler/shared';
import type { Employee, OrgUnit } from '../../types';
import type { CreateUnitInput, OrgUnitNode } from '../../services/orgService';
import { useSaveUnit } from '../../hooks/useOrg';
import ButtonSpinner from '../../components/ButtonSpinner';
import ErrorAlert from '../../components/ErrorAlert';
import PersonOptions from '../../components/PersonOptions';

interface Props {
  unit?: OrgUnitNode;
  units: OrgUnit[];
  people: Employee[];
  onClose: () => void;
}

const branchIds = (node: OrgUnitNode): number[] => [node.id, ...node.children.flatMap(branchIds)];

const toId = (value: string | number | null) => (value === '' || value === null ? null : Number(value));

const UnitModal: React.FC<Props> = ({ unit, units, people, onClose }) => {
  const { t } = useTranslation();
  const save = useSaveUnit(unit?.id);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<CreateUnitInput>({
    resolver: zodResolver(createOrgUnitBody),
    defaultValues: {
      name: unit?.name ?? '',
      parentId: unit?.parentId ?? null,
      managerUserId: unit?.managerUserId ?? null,
    },
  });

  // A unit cannot move under itself or one of its own descendants.
  const ownBranch = unit ? branchIds(unit) : [];

  return (
    <div
      className="modal show d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby="unit-modal-title"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog">
        <form
          className="modal-content"
          noValidate
          onSubmit={handleSubmit((values) => save.mutate(values, { onSuccess: onClose }))}
        >
          <div className="modal-header">
            <h5 className="modal-title" id="unit-modal-title">
              {unit ? t('orgTree.editUnit', { name: unit.name }) : t('orgTree.newUnit')}
            </h5>
            <button
              type="button"
              className="btn-close"
              aria-label={t('common.close')}
              disabled={save.isPending}
              onClick={onClose}
            />
          </div>
          <div className="modal-body">
            {save.isError && <ErrorAlert error={save.error} />}
            <div className="mb-3">
              <label htmlFor="unit-name" className="form-label">{t('orgTree.unitName')}</label>
              <input
                id="unit-name"
                className={`form-control${errors.name ? ' is-invalid' : ''}`}
                {...register('name')}
              />
              {errors.name && <div className="invalid-feedback">{errors.name.message}</div>}
            </div>
            <div className="mb-3">
              <label htmlFor="unit-parent" className="form-label">{t('orgTree.parentUnit')}</label>
              <select id="unit-parent" className="form-select" {...register('parentId', { setValueAs: toId })}>
                <option value="">{t('orgTree.noParent')}</option>
                {units
                  .filter((u) => !ownBranch.includes(u.id))
                  .map((u) => (
                    <option key={u.id} value={u.id}>{u.name}</option>
                  ))}
              </select>
            </div>
            <div className="mb-3">
              <label htmlFor="unit-manager" className="form-label">{t('orgTree.columns.manager')}</label>
              <select id="unit-manager" className="form-select" {...register('managerUserId', { setValueAs: toId })}>
                <option value="">{t('orgTree.noManager')}</option>
                <PersonOptions people={people} current={unit?.managerUserId} />
              </select>
            </div>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" disabled={save.isPending} onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={save.isPending}>
              {save.isPending && <ButtonSpinner />}
              {t('common.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default UnitModal;
