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
import { createOrgUnitBody, updateOrgUnitBody } from '@staff-scheduler/shared';
import type { Employee, OrgUnit } from '../../types';
import type { OrgUnitNode, UnitInput } from '../../services/orgService';
import { useSaveUnit } from '../../hooks/useOrg';
import FormModal from '../../components/FormModal';
import PersonOptions from '../../components/PersonOptions';

interface Props {
  unit?: OrgUnitNode;
  units: OrgUnit[];
  people: Employee[];
  onClose: () => void;
}

/** A new unit is active, so only an existing one is sent with the state. */
const unitForm = createOrgUnitBody.extend({ isActive: updateOrgUnitBody.shape.isActive });

const branchIds = (node: OrgUnitNode): number[] => [node.id, ...node.children.flatMap(branchIds)];

const toId = (value: string | number | null) => (value === '' || value === null ? null : Number(value));

const UnitModal: React.FC<Props> = ({ unit, units, people, onClose }) => {
  const { t } = useTranslation();
  const save = useSaveUnit(unit?.id);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<UnitInput>({
    resolver: zodResolver(unitForm),
    defaultValues: {
      name: unit?.name ?? '',
      description: unit?.description ?? '',
      parentId: unit?.parentId ?? null,
      managerUserId: unit?.managerUserId ?? null,
      isActive: unit?.isActive,
    },
  });

  // A unit cannot move under itself or one of its own descendants.
  const ownBranch = unit ? branchIds(unit) : [];

  return (
    <FormModal
      title={unit ? t('orgTree.editUnit', { name: unit.name }) : t('orgTree.newUnit')}
      error={save.error}
      isSaving={save.isPending}
      onSubmit={handleSubmit((values) => save.mutate(values, { onSuccess: onClose }))}
      onClose={onClose}
    >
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
        <label htmlFor="unit-description" className="form-label">{t('orgTree.description')}</label>
        <textarea id="unit-description" className="form-control" rows={2} {...register('description')} />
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
      {unit && (
        <div className="form-check mb-3">
          <input id="unit-active" type="checkbox" className="form-check-input" aria-describedby="unit-active-help" {...register('isActive')} />
          <label htmlFor="unit-active" className="form-check-label">{t('orgTree.activeUnit')}</label>
          <div id="unit-active-help" className="form-text">{t('orgTree.activeUnitHelp')}</div>
        </div>
      )}
    </FormModal>
  );
};

export default UnitModal;
