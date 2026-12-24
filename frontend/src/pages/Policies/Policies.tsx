/**
 * Policies management page.
 *
 * Two tabs:
 *   - Policies: create / list / deactivate policies (managers + admins).
 *     Renders PolicyList; its handlers and form state live in usePolicyActions.
 *   - Exceptions: filterable inbox of derogations; managers can approve/reject,
 *     requesters can cancel pending ones. Renders ExceptionList; its handlers
 *     live in useExceptionActions. Shown only while its module is on.
 *
 * The error banner and confirm modal are shared across tabs and stay here.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import { policiesKey, usePoliciesPageData } from '../../hooks/usePolicies';
import { useEnabledModules } from '../../hooks/useModules';
import PolicyList from '../Policies/PolicyList';
import ExceptionList from '../Policies/ExceptionList';
import { usePolicyActions } from './usePolicyActions';
import { useExceptionActions } from './useExceptionActions';
import ConfirmModal from '../../components/ConfirmModal';
import QueryState from '../../components/QueryState';
import ErrorAlert from '../../components/ErrorAlert';

type Tab = 'policies' | 'exceptions';

interface ConfirmState {
  show: boolean;
  title: string;
  message: string;
  onConfirm: () => void;
}

const EMPTY_CONFIRM: ConfirmState = { show: false, title: '', message: '', onConfirm: () => undefined };

const Policies: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canManage = can(user, 'policy.manage');
  const canDecide = can(user, 'policy.approve');
  const canNameOthers = can(user, 'assignment.manage');
  const isAdmin = can(user, 'settings.manage');
  const exceptionsOn = useEnabledModules().isModuleOn('policy_exceptions');

  const [activeTab, setActiveTab] = useState<Tab>('policies');
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(EMPTY_CONFIRM);
  const queryClient = useQueryClient();

  // Server state via one composite query; the action hooks below keep calling
  // refresh(), which invalidates the cached page data so all three
  // lists reload together.
  const pageQuery = usePoliciesPageData(exceptionsOn);
  const policies = pageQuery.data?.policies ?? [];
  const exceptions = pageQuery.data?.exceptions ?? [];
  const presets = pageQuery.data?.presets ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: policiesKey });

  const policyActions = usePolicyActions(presets, refresh, setError, setConfirm);
  const exceptionActions = useExceptionActions(user?.id, refresh, setError);

  return (
    <div className="container-fluid py-3">
      <h1 className="h3 mb-3">{t('policies.title')}</h1>

      {error && <ErrorAlert message={error} />}

      <QueryState
        isLoading={pageQuery.isLoading}
        isError={pageQuery.isError}
        error={pageQuery.error}
        onRetry={() => pageQuery.refetch()}
        loadingMessage={t('policies.loading')}
      >
      <ul className="nav nav-tabs mb-3">
        <li className="nav-item">
          <button
            className={`nav-link ${activeTab === 'policies' ? 'active' : ''}`}
            onClick={() => setActiveTab('policies')}
          >
            {t('policies.tabs.policies')}
          </button>
        </li>
        {exceptionsOn && (
          <li className="nav-item">
            <button
              className={`nav-link ${activeTab === 'exceptions' ? 'active' : ''}`}
              onClick={() => setActiveTab('exceptions')}
            >
              {t('policies.tabs.exceptions')}
            </button>
          </li>
        )}
      </ul>

      {activeTab === 'policies' && canManage && presets.length > 0 && (
        <div className="card mb-3">
          <div className="card-body d-flex align-items-center gap-2">
            <label className="form-label mb-0 me-2" htmlFor="compliance-preset-select">
              {t('policies.preset.title')}
            </label>
            <select
              id="compliance-preset-select"
              className="form-select form-select-sm w-auto"
              value={policyActions.selectedPreset}
              onChange={(e) => policyActions.setSelectedPreset(e.target.value)}
              disabled={policyActions.busy}
            >
              <option value="">{t('policies.preset.choose')}</option>
              {presets.map((p) => (
                <option key={p.key} value={p.key}>{p.name}</option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm btn-outline-primary"
              disabled={policyActions.busy || !policyActions.selectedPreset}
              onClick={policyActions.handleApplyPreset}
            >
              {t('policies.preset.load')}
            </button>
            {policyActions.selectedPreset && (
              <span className="text-muted small">
                {presets.find((p) => p.key === policyActions.selectedPreset)?.description}
              </span>
            )}
          </div>
        </div>
      )}

      {activeTab === 'policies' && (
        <PolicyList
          policies={policies}
          busy={policyActions.busy}
          canManage={canManage}
          currentUserId={user?.id}
          isAdmin={isAdmin}
          policyForm={policyActions.policyForm}
          onFormChange={policyActions.setPolicyForm}
          onCreatePolicy={policyActions.handleCreatePolicy}
          onToggleActive={policyActions.handleTogglePolicyActive}
          onDeletePolicy={policyActions.handleDeletePolicy}
        />
      )}

      {activeTab === 'exceptions' && exceptionsOn && (
        <ExceptionList
          exceptions={exceptions}
          policies={policies}
          busy={exceptionActions.busy}
          canDecide={canDecide}
          canNameOthers={canNameOthers}
          currentUserId={user?.id}
          exceptionForm={exceptionActions.exceptionForm}
          onFormChange={exceptionActions.setExceptionForm}
          onCreateException={exceptionActions.handleCreateException}
          onApprove={exceptionActions.handleApproveException}
          onReject={exceptionActions.handleRejectException}
          onCancel={exceptionActions.handleCancelException}
        />
      )}
      </QueryState>

      <ConfirmModal
        show={confirm.show}
        title={confirm.title}
        message={confirm.message}
        onConfirm={confirm.onConfirm}
        onCancel={() => setConfirm((prev) => ({ ...prev, show: false }))}
      />
    </div>
  );
};

export default Policies;
