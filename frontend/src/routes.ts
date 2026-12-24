import { lazy, type ComponentType } from 'react';

export interface AppRoute {
  path: string;
  icon: string;
  /** Key of its text. */
  label: string;
  page: ComponentType;
  /** Any one of these codes opens the page; without it every signed-in user may. */
  anyOf?: string[];
  /** The optional module the page belongs to; core pages have none. */
  module?: string;
}

/**
 * The pages behind the login, in menu order. The router and the sidebar both
 * read this table, so a menu entry cannot lead to a page its user may not open.
 */
export const APP_ROUTES: AppRoute[] = [
  {
    path: '/dashboard',
    icon: 'bi-speedometer2',
    label: 'nav.dashboard',
    page: lazy(() => import('./pages/Dashboard/Dashboard')),
  },
  {
    path: '/employees',
    icon: 'bi-people',
    label: 'nav.employees',
    page: lazy(() => import('./pages/Employees/Employees')),
    anyOf: ['employee.read'],
  },
  {
    path: '/shifts',
    icon: 'bi-clock',
    label: 'nav.shifts',
    page: lazy(() => import('./pages/Shifts/Shifts')),
    anyOf: ['shift.manage'],
  },
  {
    path: '/schedule',
    icon: 'bi-calendar3',
    label: 'nav.schedule',
    page: lazy(() => import('./pages/Schedule/Schedule')),
    anyOf: ['schedule.read'],
  },
  {
    path: '/reports',
    icon: 'bi-graph-up',
    label: 'nav.reports',
    page: lazy(() => import('./pages/Reports/Reports')),
    anyOf: ['report.read'],
  },
  {
    path: '/org',
    icon: 'bi-diagram-3',
    label: 'nav.organization',
    page: lazy(() => import('./pages/Org/OrgManagement')),
    anyOf: ['org_unit.read'],
  },
  {
    path: '/policies',
    icon: 'bi-shield-check',
    label: 'nav.policies',
    page: lazy(() => import('./pages/Policies/Policies')),
    anyOf: ['policy.read'],
  },
  {
    path: '/governance',
    icon: 'bi-diagram-3-fill',
    label: 'nav.governance',
    page: lazy(() => import('./pages/Governance/Governance')),
    anyOf: ['responsibility.read'],
    module: 'governance',
  },
  // Open to everyone: your own profile shows who decides your requests, and
  // the server refuses another person's without org_unit.read.
  {
    path: '/authority',
    icon: 'bi-person-check',
    label: 'nav.authority',
    page: lazy(() => import('./pages/Org/Authority')),
    module: 'governance',
  },
  {
    path: '/org-chart',
    icon: 'bi-diagram-3',
    label: 'nav.orgChart',
    page: lazy(() => import('./pages/OrgChart/OrgChart')),
    anyOf: ['org_unit.read'],
  },
  {
    path: '/governance/raci-matrix',
    icon: 'bi-grid-3x3',
    label: 'nav.raciMatrix',
    page: lazy(() => import('./pages/Governance/RaciMatrix')),
    anyOf: ['responsibility.read'],
    module: 'governance',
  },
  {
    path: '/admin/rbac',
    icon: 'bi-person-badge',
    label: 'nav.roles',
    page: lazy(() => import('./pages/Admin/RbacManagement')),
    anyOf: ['role.manage'],
  },
  // Open to everyone: the tabs about the organization are gated inside.
  {
    path: '/settings',
    icon: 'bi-gear',
    label: 'nav.settings',
    page: lazy(() => import('./pages/Settings/Settings')),
  },
  {
    path: '/attendance',
    icon: 'bi-fingerprint',
    label: 'nav.attendance',
    page: lazy(() => import('./pages/Attendance/Attendance')),
  },
  {
    path: '/my-shifts',
    icon: 'bi-calendar-check',
    label: 'nav.myShifts',
    page: lazy(() => import('./pages/Assignments/MyAssignments')),
  },
  {
    path: '/time-off',
    icon: 'bi-calendar-x',
    label: 'nav.timeOff',
    page: lazy(() => import('./pages/TimeOff/TimeOff')),
  },
  {
    path: '/shift-swaps',
    icon: 'bi-arrow-left-right',
    label: 'nav.shiftSwaps',
    page: lazy(() => import('./pages/ShiftSwaps/ShiftSwaps')),
  },
  {
    path: '/shift-templates',
    icon: 'bi-files',
    label: 'nav.shiftTemplates',
    page: lazy(() => import('./pages/Shifts/ShiftTemplates')),
    anyOf: ['schedule.read'],
  },
  {
    path: '/directory',
    icon: 'bi-journal-text',
    label: 'nav.directory',
    page: lazy(() => import('./pages/Directory/Directory')),
  },
  {
    path: '/on-call',
    icon: 'bi-telephone',
    label: 'nav.onCall',
    page: lazy(() => import('./pages/OnCall/OnCall')),
    module: 'on_call',
  },
  {
    path: '/timeline',
    icon: 'bi-bar-chart-steps',
    label: 'nav.timeline',
    page: lazy(() => import('./pages/Timeline/Timeline')),
    anyOf: ['timeline.read'],
  },
  {
    path: '/admin/users',
    icon: 'bi-person-badge',
    label: 'nav.userAccounts',
    page: lazy(() => import('./pages/Admin/UserAccounts')),
    anyOf: ['user.read', 'user.read_all'],
  },
  {
    path: '/admin/employment-contracts',
    icon: 'bi-file-earmark-text',
    label: 'nav.contracts',
    page: lazy(() => import('./pages/Admin/EmploymentContracts')),
    anyOf: ['employee.read'],
  },
  {
    path: '/admin/skills',
    icon: 'bi-award',
    label: 'nav.skills',
    page: lazy(() => import('./pages/Admin/Skills')),
    anyOf: ['employee.read'],
  },
  {
    path: '/admin/pairings',
    icon: 'bi-people-fill',
    label: 'nav.pairingRules',
    page: lazy(() => import('./pages/Admin/Pairings')),
    anyOf: ['employee.manage'],
  },
  {
    path: '/approvals/pending',
    icon: 'bi-inbox',
    label: 'nav.pendingApprovals',
    page: lazy(() => import('./pages/Approvals/PendingApprovals')),
  },
  // delegation.manage is the administered form, delegation.self the one where
  // each person passes on their own authority.
  {
    path: '/delegations',
    icon: 'bi-person-check',
    label: 'nav.delegations',
    page: lazy(() => import('./pages/Delegations/Delegations')),
    anyOf: ['delegation.manage', 'delegation.self'],
  },
  {
    path: '/admin/audit-logs',
    icon: 'bi-journal-text',
    label: 'nav.auditLog',
    page: lazy(() => import('./pages/Admin/AuditLogs')),
    anyOf: ['audit.read'],
  },
  {
    path: '/admin/approval-workflows',
    icon: 'bi-diagram-2',
    label: 'nav.approvalFlows',
    page: lazy(() => import('./pages/Admin/ApprovalWorkflows')),
    anyOf: ['approval.manage'],
  },
];
