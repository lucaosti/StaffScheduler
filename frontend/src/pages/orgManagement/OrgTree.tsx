/**
 * OrgTree — Org unit hierarchy display and create/edit/delete actions.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OrgUnit, OrgUnitNode } from '../../services/orgService';
import { useDeleteUnit } from '../../hooks/useOrg';
import { usePeopleQuery } from '../../hooks/useEmployees';
import { personName } from '../../utils/personName';
import ConfirmModal from '../../components/ConfirmModal';
import EmptyState from '../../components/EmptyState';
import ErrorAlert from '../../components/ErrorAlert';
import UnitModal from './UnitModal';

/** Stands in for the unit when the dialog creates one. */
const NEW_UNIT = 'new';

interface Props {
  units: OrgUnit[];
  tree: OrgUnitNode[];
  canAdmin: boolean;
  onViewMembers: (id: number) => void;
}

const OrgTree: React.FC<Props> = ({ units, tree, canAdmin, onViewMembers }) => {
  const { t } = useTranslation();
  const peopleQuery = usePeopleQuery();
  const people = peopleQuery.data ?? [];
  const deleteUnit = useDeleteUnit();
  const [editing, setEditing] = useState<OrgUnitNode | typeof NEW_UNIT | null>(null);
  const [deleting, setDeleting] = useState<OrgUnitNode | null>(null);

  const rows = (nodes: OrgUnitNode[], depth = 0): JSX.Element[] =>
    nodes.flatMap((n) => [
      <tr key={n.id}>
        <td>
          <span style={{ paddingInlineStart: depth * 16 }}>
            <i className="bi bi-diagram-3 me-2" aria-hidden="true" />
            {n.name}
          </span>
        </td>
        <td>{n.managerUserId === null ? '-' : personName(people, n.managerUserId)}</td>
        <td>
          <span className={`badge ${n.isActive ? 'bg-success' : 'bg-secondary'}`}>
            {n.isActive ? t('orgTree.active') : t('orgTree.inactive')}
          </span>
        </td>
        <td className="text-end">
          <button className="btn btn-sm btn-outline-primary me-1" onClick={() => onViewMembers(n.id)}>
            {t('orgTree.members')}
          </button>
          {canAdmin && (
            <>
              <button
                className="btn btn-sm btn-outline-primary me-1"
                onClick={() => setEditing(n)}
                disabled={peopleQuery.isLoading}
              >
                {t('common.edit')}
              </button>
              <button
                className="btn btn-sm btn-outline-danger"
                onClick={() => setDeleting(n)}
                disabled={deleteUnit.isPending}
              >
                {t('common.delete')}
              </button>
            </>
          )}
        </td>
      </tr>,
      ...rows(n.children, depth + 1),
    ]);

  return (
    <div className="card">
      <div className="card-body">
        {deleteUnit.isError && <ErrorAlert error={deleteUnit.error} />}
        {canAdmin && (
          <div className="text-end mb-3">
            <button className="btn btn-primary" onClick={() => setEditing(NEW_UNIT)} disabled={peopleQuery.isLoading}>
              <i className="bi bi-plus-lg me-2" aria-hidden="true" />
              {t('orgTree.newUnit')}
            </button>
          </div>
        )}

        {tree.length === 0 ? (
          <EmptyState
            icon="bi-diagram-3"
            title={t('orgTree.emptyTitle')}
            message={t('orgTree.emptyMessage')}
          />
        ) : (
          <table className="table table-hover">
            <thead>
              <tr>
                <th scope="col">{t('orgTree.columns.unit')}</th>
                <th scope="col">{t('orgTree.columns.manager')}</th>
                <th scope="col">{t('orgTree.columns.status')}</th>
                <th scope="col" className="text-end">{t('orgTree.columns.actions')}</th>
              </tr>
            </thead>
            <tbody>{rows(tree)}</tbody>
          </table>
        )}
      </div>

      {editing && (
        <UnitModal
          unit={editing === NEW_UNIT ? undefined : editing}
          units={units}
          people={people}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmModal
        show={deleting !== null}
        title={t('orgManagement.deleteUnit.title')}
        message={t('orgManagement.deleteUnit.message')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          deleteUnit.mutate(deleting!.id);
          setDeleting(null);
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
};

export default OrgTree;
