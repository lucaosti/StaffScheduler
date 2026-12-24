/**
 * ApprovalWorkflows — Admin configuration page for multi-step approval workflows.
 *
 * Each workflow ties a change type (e.g. "TimeOff.Request") to an ordered list
 * of approver steps. Steps can delegate to a unit manager, the manager chain,
 * a specific company role, or a specific user.
 *
 * The list (with its inline step viewer) lives in WorkflowTable; the
 * create/edit form and step editor live in WorkflowModal. This file owns the
 * query wiring and the modal-open/delete-confirm state.
 *
 * Requires `approval.manage` permission; the route is protected via PermissionRoute.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApprovalWorkflow, CreateWorkflowBody } from '../../services/approvalWorkflowService';
import { useApprovalWorkflowsQuery, useApprovalWorkflowMutations } from '../../hooks/useApprovalWorkflows';
import WorkflowTable from './WorkflowTable';
import WorkflowModal, { type WorkflowUpdatePayload } from './WorkflowModal';
import Modal from '../../components/Modal';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';
import ButtonSpinner from '../../components/ButtonSpinner';

const ApprovalWorkflows: React.FC = () => {
  const { t } = useTranslation();
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [showModal, setShowModal] = useState(false);
  const [modalMode, setModalMode] = useState<'create' | 'edit'>('create');
  const [editing, setEditing] = useState<ApprovalWorkflow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ApprovalWorkflow | null>(null);

  const workflowsQuery = useApprovalWorkflowsQuery();
  const workflows = workflowsQuery.data ?? [];
  const { create, update, remove } = useApprovalWorkflowMutations();
  const saving = create.isPending || update.isPending;
  const deleting = remove.isPending;

  const openCreate = () => {
    setModalMode('create');
    setEditing(null);
    setShowModal(true);
  };

  const openEdit = (w: ApprovalWorkflow) => {
    setModalMode('edit');
    setEditing(w);
    setShowModal(true);
  };

  const handleCreate = async (body: CreateWorkflowBody) => {
    await create.mutateAsync(body);
    setShowModal(false);
  };

  const handleUpdate = async (id: number, body: WorkflowUpdatePayload) => {
    await update.mutateAsync({ id, ...body });
    setShowModal(false);
  };

  const openDelete = (w: ApprovalWorkflow) => {
    setDeleteError(null);
    setDeleteTarget(w);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    try {
      await remove.mutateAsync(deleteTarget.id);
      setDeleteTarget(null);
    } catch (e) {
      setDeleteError((e as Error).message ?? t('admin.approvalWorkflows.errors.deleteFailed'));
    }
  };

  return (
    <div className="container-fluid py-4">
      <div className="row mb-3">
        <div className="col d-flex align-items-center justify-content-between">
          <div>
            <h1 className="h3 mb-0">{t('admin.approvalWorkflows.title')}</h1>
            <p className="text-muted mb-0 small">{t('admin.approvalWorkflows.subtitle')}</p>
          </div>
          <button className="btn btn-primary btn-sm" onClick={openCreate}>
            <i className="bi bi-plus-lg me-1" aria-hidden="true"></i>{t('admin.approvalWorkflows.newWorkflow')}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-body p-0">
          <QueryState
            isLoading={workflowsQuery.isLoading}
            isError={workflowsQuery.isError}
            error={workflowsQuery.error}
            onRetry={() => workflowsQuery.refetch()}
            isEmpty={workflows.length === 0}
            empty={<div className="text-center text-muted py-5">{t('admin.approvalWorkflows.empty')}</div>}
          >
            <WorkflowTable workflows={workflows} onEdit={openEdit} onDelete={openDelete} />
          </QueryState>
        </div>
      </div>

      <WorkflowModal
        show={showModal}
        mode={modalMode}
        editing={editing}
        saving={saving}
        onClose={() => setShowModal(false)}
        onCreate={handleCreate}
        onUpdate={handleUpdate}
      />

      {/* Delete Confirm Modal */}
      {deleteTarget && (
        <Modal
          title={t('admin.approvalWorkflows.deleteModal.title')}
          onClose={() => setDeleteTarget(null)}
          busy={deleting}
        >
          <div className="modal-body">
            {deleteError && <ErrorAlert message={deleteError} />}
            {t('admin.approvalWorkflows.deleteModal.confirmPrefix')} <strong>{t(`changeTypes.${deleteTarget.changeType}`)}</strong>?
            <p className="mt-2 text-muted small">
              {t('admin.approvalWorkflows.deleteModal.warning')}
            </p>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={() => setDeleteTarget(null)} disabled={deleting}>{t('common.cancel')}</button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={handleDeleteConfirm}
              disabled={deleting}
              aria-label={t('admin.approvalWorkflows.deleteModal.confirmAriaLabel', { changeType: t(`changeTypes.${deleteTarget.changeType}`) })}
            >
              {deleting ? (
                <><ButtonSpinner />{t('admin.approvalWorkflows.deleteModal.deleting')}</>
              ) : t('common.delete')}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
};

export default ApprovalWorkflows;
