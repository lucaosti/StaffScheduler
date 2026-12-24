/**
 * Org management page.
 *
 * Provides five tabs:
 *   - Tree: view the org tree; administrators create, edit and delete units.
 *     Fully self-contained in OrgTree.
 *   - Departments: list, create, edit, staff and delete departments.
 *     Fully self-contained in DepartmentsTab.
 *   - Members: list memberships of a selected unit and add / promote-to-primary / remove.
 *     Renders MemberList; its handlers live in useOrgMembersActions.
 *   - Holidays: the public holidays of a unit. Fully self-contained in HolidaysTab.
 *   - Loans: create a cross-department loan request, view the list, and act on pending ones.
 *     Fully self-contained in LoansTab. Shown only while the loans module is on.
 *
 * The error banner and the remove confirm modal of the members tab stay here.
 * Auto-approval is decided server-side by the `Loan.Request` workflow — the UI
 * just shows whatever `status` the backend returns.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import {
  orgKeys,
  useOrgUnitsQuery,
  useOrgUnitMembersQuery,
  useOrgLoansQuery,
} from '../../hooks/useOrg';
import { useEnabledModules } from '../../hooks/useModules';
import { usePeopleQuery } from '../../hooks/useEmployees';
import ErrorAlert from '../../components/ErrorAlert';
import OrgTree from '../orgManagement/OrgTree';
import MemberList from '../orgManagement/MemberList';
import DepartmentsTab from './DepartmentsTab';
import HolidaysTab from './HolidaysTab';
import LoansTab from './LoansTab';
import { useOrgMembersActions } from './useOrgMembersActions';
import ConfirmModal from '../../components/ConfirmModal';
import QueryState from '../../components/QueryState';

type Tab = 'tree' | 'departments' | 'members' | 'holidays' | 'loans';

// Not a literal in the JSX-attribute sense — a state value used from inside
// an event handler prop, kept as an identifier so the i18n literal-string
// lint rule (which inspects JSX attribute expressions) does not fire on it.
const MEMBERS_TAB: Tab = 'members';

interface ConfirmState {
  show: boolean;
  title: string;
  message: string;
  onConfirm: () => void;
}

const EMPTY_CONFIRM: ConfirmState = { show: false, title: '', message: '', onConfirm: () => undefined };

const OrgManagement: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canManageUnits = can(user, 'org_unit.manage');
  const canManageMembers = can(user, 'employee.manage');
  const loansOn = useEnabledModules().isModuleOn('loans');

  const [activeTab, setActiveTab] = useState<Tab>('tree');
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(EMPTY_CONFIRM);
  const [selectedUnitId, setSelectedUnitId] = useState<number | null>(null);

  // Server state via TanStack Query. The members and loans tabs keep calling
  // refreshMembers/refreshLoans, but those now invalidate the relevant cache
  // key (so a single edit refreshes exactly the affected data) rather than
  // re-fetching into local state by hand.
  const queryClient = useQueryClient();
  const unitsQuery = useOrgUnitsQuery();
  const loansQuery = useOrgLoansQuery(loansOn);
  const membersQuery = useOrgUnitMembersQuery(selectedUnitId);
  const peopleQuery = usePeopleQuery();
  const people = peopleQuery.data ?? [];

  const units = unitsQuery.data?.units ?? [];
  const tree = unitsQuery.data?.tree ?? [];
  const loans = loansQuery.data ?? [];
  const members = membersQuery.data ?? [];

  const refreshLoans = () => queryClient.invalidateQueries({ queryKey: orgKeys.loans });
  // The members query is keyed by the currently-selected unit, so invalidating
  // the whole family refreshes whichever unit is in view.
  const refreshMembers = () =>
    queryClient.invalidateQueries({ queryKey: ['org', 'unit-members'] });

  const memberActions = useOrgMembersActions(selectedUnitId, refreshMembers, setError, setConfirm);

  return (
    <div className="container-fluid py-3">
      <h1 className="h3 mb-3">{t('orgManagement.title')}</h1>

      {error && (
        <div className="alert alert-danger alert-dismissible" role="alert">
          {error}
          <button
            type="button"
            className="btn-close"
            aria-label={t('common.close')}
            onClick={() => setError(null)}
          />
        </div>
      )}
      {peopleQuery.isError && <ErrorAlert error={peopleQuery.error} onRetry={peopleQuery.refetch} />}

      <QueryState
        isLoading={unitsQuery.isLoading || loansQuery.isLoading}
        isError={unitsQuery.isError || loansQuery.isError}
        error={unitsQuery.error ?? loansQuery.error}
        onRetry={() => { unitsQuery.refetch(); if (loansOn) loansQuery.refetch(); }}
        loadingMessage={t('orgManagement.loading')}
      >
      <ul className="nav nav-tabs mb-3">
        <li className="nav-item">
          <button
            className={`nav-link ${activeTab === 'tree' ? 'active' : ''}`}
            onClick={() => setActiveTab('tree')}
          >
            {t('orgManagement.tabs.tree')}
          </button>
        </li>
        <li className="nav-item">
          <button
            className={`nav-link ${activeTab === 'departments' ? 'active' : ''}`}
            onClick={() => setActiveTab('departments')}
          >
            {t('orgManagement.tabs.departments')}
          </button>
        </li>
        <li className="nav-item">
          <button
            className={`nav-link ${activeTab === 'members' ? 'active' : ''}`}
            onClick={() => setActiveTab('members')}
          >
            {t('orgManagement.tabs.members')}
          </button>
        </li>
        <li className="nav-item">
          <button
            className={`nav-link ${activeTab === 'holidays' ? 'active' : ''}`}
            onClick={() => setActiveTab('holidays')}
          >
            {t('orgManagement.tabs.holidays')}
          </button>
        </li>
        {loansOn && (
          <li className="nav-item">
            <button
              className={`nav-link ${activeTab === 'loans' ? 'active' : ''}`}
              onClick={() => setActiveTab('loans')}
            >
              {t('orgManagement.tabs.loans')}
            </button>
          </li>
        )}
      </ul>

      {activeTab === 'tree' && (
        <OrgTree
          units={units}
          tree={tree}
          canAdmin={canManageUnits}
          onViewMembers={(id) => {
            setSelectedUnitId(id);
            setActiveTab(MEMBERS_TAB);
          }}
        />
      )}

      {activeTab === 'departments' && <DepartmentsTab units={units} />}

      {activeTab === 'members' && (
        <MemberList
          units={units}
          selectedUnitId={selectedUnitId}
          members={members}
          people={people}
          busy={memberActions.busy}
          canManage={canManageMembers}
          memberForm={memberActions.memberForm}
          onUnitSelect={setSelectedUnitId}
          onMemberFormChange={memberActions.setMemberForm}
          onAddMember={memberActions.handleAddMember}
          onSetPrimary={memberActions.handleSetPrimary}
          onRemoveMember={memberActions.handleRemoveMember}
        />
      )}

      {activeTab === 'holidays' && <HolidaysTab units={units} canManage={canManageUnits} />}

      {activeTab === 'loans' && loansOn && (
        <LoansTab
          units={units}
          loans={loans}
          people={people}
          refreshLoans={refreshLoans}
          setError={setError}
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

export default OrgManagement;
