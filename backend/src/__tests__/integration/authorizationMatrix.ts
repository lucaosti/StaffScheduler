/**
 * The authorization matrix: every mounted operation, what admits a caller to
 * it, and how org-unit scope applies (#909).
 *
 * WHY A DECLARED TABLE. Authorization regressed silently for as long as it was
 * only implied by the code: two shift routes required no permission at all and
 * nothing noticed, and scope was enforced on four reads out of a hundred
 * operations (#813). `authorization.integration.test.ts` holds the running app
 * to this table in both directions — an operation without an entry fails, an
 * entry whose gate differs from the route's chain fails, every `unit` entry
 * must be probed with another unit's ids and refused, and every `filtered` one
 * must be list-probed — so a change to who may do what has to be made here,
 * deliberately, where review sees it.
 *
 * Keys are `METHOD path` exactly as `openapi.json` spells them (the spec must
 * list every mounted operation); `EXTRA_OPERATIONS` holds the few routes that
 * live outside the versioned API.
 *
 * `requires` — the permission codes `requirePermission` enforces on the route,
 *   `[]` for any signed-in caller (the handler or service may decide further:
 *   see `owner`), `'public'` for routes outside `authenticate`.
 * `owner` — who passes without a permission, when ownership decides.
 * `scope` — how org-unit scope applies:
 *   - `unit`: the operation names a unit-owned row (path or body); out of scope
 *     is 404. Probed in the suite.
 *   - `filtered`: a list or aggregate bounded by the caller's scope. Probed.
 *   - `self`: acts only on the caller's own data.
 *   - `shared`: organization-wide reference data that a unit-scoped holder may
 *     read or keep (the skills catalog, the org tree) — harmless under a scoped
 *     grant, so it does not make its code organization-wide.
 *   - `org`: organization-wide authority a unit cannot bound (roles, settings,
 *     audit). Its codes cannot be delegated for a unit (DelegationService).
 * `note` — required for `org` and `shared`: the reason, asserted
 *   non-empty, so classifying an operation out of scope is a stated decision.
 * `handler` — permission codes the handler (not the route chain) checks. It
 *   must be declared, `[]` included, for every signed-in operation that is
 *   neither `self` nor owner-decided with an empty `requires`, so the suite's
 *   derivation of unit-boundable codes sees every code an operation uses.
 * `module` — the optional module whose guard the route carries; with the module off
 *   the operation answers 404. Core operations have none.
 * `shared` is read-only by definition: the suite refuses it on anything but
 *   GET, since a write to organization-wide data is organization-wide authority.
 *
 * @author Luca Ostinelli
 */

export type ScopeRule = 'unit' | 'filtered' | 'self' | 'shared' | 'org';

export interface AuthzRule {
  requires: 'public' | string[];
  owner?: string;
  scope: ScopeRule;
  note?: string;
  handler?: string[];
  module?: string;
}

const pub = (note: string): AuthzRule => ({ requires: 'public', scope: 'org', note });
const org = (note: string, ...requires: string[]): AuthzRule => ({ requires, scope: 'org', note });
const shared = (note: string, ...requires: string[]): AuthzRule => ({ requires, scope: 'shared', note });
/** Self-service: `owner` names whose data it acts on, which the suite requires. */
const self = (owner: string): AuthzRule => ({ requires: [], scope: 'self', owner });
const unit = (...requires: string[]): AuthzRule => ({ requires, scope: 'unit' });
const owned = (owner: string, ...requires: string[]): AuthzRule => ({ requires, owner, scope: 'unit' });
const filtered = (...requires: string[]): AuthzRule => ({ requires, scope: 'filtered' });
/** The same rule, declaring the codes its handler checks. */
const h = (rule: AuthzRule, ...handler: string[]): AuthzRule => ({ ...rule, handler });
/** The same rule on a route that exists only while its optional module is on. */
const mod = (module: string, rule: AuthzRule): AuthzRule => ({ ...rule, module });

const CONFIG = 'organization-wide configuration; no unit owns it';
const APPROVAL_CONFIG = 'approval workflows and routing are configured for the whole organization';
const RBAC = 'role administration assigns any role to anyone, organization-wide by design';
const AUDIT = 'the audit trail spans the organization';
const RESPONSIBILITY = 'responsibility rules are organization-wide routing configuration';
const POLICY = 'policies are organization-wide configuration';
const PRIVACY = 'a person\'s data lies in every unit they ever worked in';
const PUBLIC = 'outside authenticate: answers before any session exists';
const MANAGES = 'settings.manage or department.manage over its unit; an organization-wide department.manage only as its head';
const SEES = 'whoever manages its unit, heads it or belongs to it';

export const AUTHORIZATION_MATRIX: Record<string, AuthzRule> = {
  'GET /approval-workflows': org(APPROVAL_CONFIG, 'approval.manage'),
  'POST /approval-workflows': org(APPROVAL_CONFIG, 'approval.manage'),
  'PUT /approval-workflows/{id}': org(APPROVAL_CONFIG, 'approval.manage'),
  'DELETE /approval-workflows/{id}': org(APPROVAL_CONFIG, 'approval.manage'),
  'GET /approval-workflows/{type}': org(APPROVAL_CONFIG, 'approval.manage'),
  'POST /approval-workflows/escalate': org('escalates overdue approvals across the organization', 'approval.manage'),

  'GET /assignments': filtered('assignment.manage'),
  'GET /assignments/export': filtered('assignment.manage'),
  'POST /assignments': unit('assignment.manage'),
  'POST /assignments/bulk': unit('assignment.manage'),
  'POST /assignments/batch': unit('assignment.manage'),
  'GET /assignments/{id}': owned('the assigned user, or assignment.manage over its unit'),
  'PUT /assignments/{id}': unit('assignment.manage'),
  'DELETE /assignments/{id}': unit('assignment.manage'),
  'PATCH /assignments/{id}/complete': unit('assignment.manage'),
  'PATCH /assignments/{id}/confirm': owned('the assigned user, or assignment.manage over its unit'),
  'PATCH /assignments/{id}/decline': owned('the assigned user, or assignment.manage over its unit'),
  'GET /assignments/{id}/swap-candidates': self('the caller must own the assignment; candidates are bounded by their units'),
  'GET /assignments/department/{departmentId}': unit('assignment.manage'),
  'GET /assignments/shift/{shiftId}': unit('assignment.manage'),
  'GET /assignments/shift/{shiftId}/available-employees': unit('assignment.manage'),
  'GET /assignments/user/{userId}': owned('the user themselves, or assignment.manage over a unit they belong to'),

  'GET /attendance': h({ requires: [], owner: 'own records; attendance.read/approve see their scope', scope: 'filtered' }, 'attendance.read', 'attendance.approve'),
  'GET /attendance/export': h({ requires: [], owner: 'own records; attendance.read/approve see their scope', scope: 'filtered' }, 'attendance.read', 'attendance.approve'),
  'POST /attendance': unit('attendance.approve'),
  'GET /attendance/{id}': owned('the punching user, or attendance.read/approve over their unit'),
  'POST /attendance/{id}/approve': unit('attendance.approve'),
  'POST /attendance/{id}/reject': unit('attendance.approve'),
  'POST /attendance/{id}/correct': unit('attendance.approve'),
  'POST /attendance/{id}/clock-out': self('the caller\'s own open punch'),
  'POST /attendance/clock-in': self('the caller\'s own punch'),
  'GET /attendance/cost-estimate': mod('budgets', unit('attendance.read')),
  'GET /attendance/timesheet': unit('attendance.read'),
  'GET /attendance/periods': filtered('attendance.read'),
  'POST /attendance/periods': unit('attendance.approve'),
  'DELETE /attendance/periods/{id}': unit('attendance.approve'),
  'GET /attendance/periods/{id}/export': unit('attendance.read'),
  'POST /attendance/kiosk/punch': mod('kiosk', pub('kiosk device credential, bound to one department')),

  'GET /audit-logs': org(AUDIT, 'audit.read'),
  'GET /audit-logs/{id}': org(AUDIT, 'audit.read'),
  'GET /audit-logs/export': org(AUDIT, 'audit.read'),

  'POST /auth/2fa/challenge': self('the caller\'s own second factor'),
  'POST /auth/2fa/disable': self('the caller\'s own second factor'),
  'POST /auth/2fa/enable': self('the caller\'s own second factor'),
  'GET /auth/2fa/methods': self('the caller\'s own second factors'),
  'POST /auth/2fa/setup': self('the caller\'s own second factor'),
  'POST /auth/2fa/verify': self('the caller\'s own second factor'),
  'POST /auth/login': pub(PUBLIC),
  'POST /auth/login/challenge': pub(PUBLIC),
  'POST /auth/password': self('the caller\'s own password'),
  'POST /auth/password-reset/confirm': pub('the one-time link'),
  'POST /auth/password-reset/request': pub(PUBLIC),
  'POST /auth/refresh': pub('refresh-token cookie'),
  'POST /auth/refresh/logout': pub('revokes whatever session it is presented with'),
  'GET /auth/sso/{id}/callback': mod('sso', pub(PUBLIC)),
  'GET /auth/sso/{id}/login': mod('sso', pub(PUBLIC)),
  'GET /auth/sso/providers': mod('sso', pub(PUBLIC)),
  'GET /auth/verify': self('the caller\'s own session and account'),

  'GET /calendar/aggregate.ics': pub('feed token; visibility recomputed from its owner, delegation scopes included'),
  'GET /calendar/department/{id}.ics': pub('feed token of the owner'),
  'GET /calendar/feed.ics': pub('feed token of the owner'),
  'GET /calendar/tokens': self('the caller\'s own feed tokens'),
  'POST /calendar/tokens': self('the caller\'s own feed tokens'),
  'DELETE /calendar/tokens/{id}': self('the caller\'s own feed tokens'),

  'GET /cost-plans': mod('budgets', filtered('report.read')),
  'POST /cost-plans': mod('budgets', unit('report.manage')),
  'GET /cost-plans/{id}': mod('budgets', unit('report.read')),
  'PUT /cost-plans/{id}': mod('budgets', unit('report.manage')),
  'DELETE /cost-plans/{id}': mod('budgets', unit('report.manage')),

  'GET /dashboard/attention-items': h({ requires: [], owner: 'the units the caller belongs to; report.read sees its scope', scope: 'filtered' }, 'report.read'),
  'GET /dashboard/stats': h({ requires: [], owner: 'the units the caller belongs to; report.read sees its scope', scope: 'filtered' }, 'report.read'),

  // On CONSTANT_ENDPOINTS: the rule itself, the same for every caller.
  'GET /delegations/delegable-for-unit': { requires: [], scope: 'self', note: 'the codes a unit-scoped delegation may carry: a constant' },
  'GET /delegations': self('delegations the caller gave or received'),
  'POST /delegations': self('delegation.manage or delegation.self; codes and scope must be the delegator\'s own (#814)'),
  'DELETE /delegations/{id}': self('the delegator only'),

  // Creating, moving, deleting and staffing a department change which unit its
  // schedules, shifts and assignments belong to, so both ends are scoped.
  'GET /departments': h({ requires: [], owner: SEES, scope: 'filtered' }, 'department.manage', 'settings.manage'),
  'POST /departments': owned('the department must be placed in one of the caller\'s units', 'department.manage'),
  'GET /departments/{id}': h(owned(SEES), 'department.manage', 'settings.manage'),
  'PUT /departments/{id}': h(owned(`${MANAGES}; any new unit must be in scope`), 'department.manage', 'settings.manage'),
  'DELETE /departments/{id}': h(owned('settings.manage over its unit'), 'settings.manage'),
  'GET /departments/{id}/geofences': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'POST /departments/{id}/geofences': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'PUT /departments/{id}/geofences/{geofenceId}': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'DELETE /departments/{id}/geofences/{geofenceId}': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'GET /departments/{id}/kiosks': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'POST /departments/{id}/kiosks': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'DELETE /departments/{id}/kiosks/{kioskId}': mod('kiosk', h(owned(MANAGES), 'department.manage', 'settings.manage')),
  'GET /departments/{id}/stats': h(owned(SEES), 'department.manage', 'settings.manage'),
  'POST /departments/{id}/users': h(owned(`${MANAGES}; the person must be in scope`), 'department.manage', 'settings.manage'),
  'DELETE /departments/{id}/users/{userId}': h(owned(`${MANAGES}; the person must be in scope`), 'department.manage', 'settings.manage'),

  'POST /directory/import-vcard': unit('user.manage'),
  'POST /directory/import-vcard/preview': org('parses a file of accounts for the whole organization; writes nothing', 'user.manage'),
  'GET /directory/me': self('the caller\'s own profile'),
  'GET /directory/users/{id}': unit('user.read'),
  'PUT /directory/users/{id}/fields': unit('user.manage'),
  'DELETE /directory/users/{id}/fields/{key}': unit('user.manage'),
  'GET /directory/users/{id}/vcard': owned('the user themselves, or user.read over a unit they belong to'),
  'GET /directory/vcard.vcf': unit('user.read'),

  'GET /employee-field-policies': h(org('the caller\'s organization field rules')),
  'PUT /employee-field-policies': org(CONFIG, 'settings.manage'),
  'DELETE /employee-field-policies': org(CONFIG, 'settings.manage'),

  'GET /employee-pairings': filtered('employee.manage'),
  'POST /employee-pairings': unit('employee.manage'),
  'GET /employee-pairings/{id}': unit('employee.manage'),
  'PUT /employee-pairings/{id}': unit('employee.manage'),
  'DELETE /employee-pairings/{id}': unit('employee.manage'),

  'GET /employees': filtered('employee.read'),
  'GET /employees/export': filtered('employee.read'),
  'POST /employees': unit('employee.manage'),
  'POST /employees/batch': unit('employee.manage'),
  'GET /employees/{id}': unit('employee.read'),
  'PUT /employees/{id}': unit('employee.manage'),
  'DELETE /employees/{id}': unit('employee.manage'),
  'GET /employees/{id}/skills': unit('employee.read'),
  'POST /employees/{id}/skills': unit('employee.manage'),
  'DELETE /employees/{id}/skills/{skillId}': unit('employee.manage'),
  'GET /employees/department/{departmentId}': unit('employee.read'),

  'GET /employment-contracts': shared('the catalog of contract types, owned by no unit', 'employee.read'),
  'POST /employment-contracts': org('a contract type is organization-wide; editing it changes every unit\'s limits', 'preferences.manage'),
  'GET /employment-contracts/{id}': shared('one contract type of the catalog', 'employee.read'),
  // preferences.manage is held by the default Manager role, so a manager of one
  // ward can change these limits for every unit — tracked in #926.
  'PUT /employment-contracts/{id}': org('a contract type is organization-wide; editing it changes every unit\'s limits, and the default Manager role holds preferences.manage (#926)', 'preferences.manage'),
  'GET /employment-contracts/users/{userId}': unit('employee.read'),
  'POST /employment-contracts/users/{userId}': unit('preferences.manage'),
  'GET /employment-contracts/users/{userId}/leave': unit('employee.read'),
  'PUT /employment-contracts/users/{userId}/leave': unit('preferences.manage'),
  'PUT /employment-contracts/users/{userId}/{id}': unit('preferences.manage'),
  'DELETE /employment-contracts/users/{userId}/{id}': unit('preferences.manage'),

  'GET /events/stream': self('events published to the caller'),
  'GET /health': pub('liveness probe'),
  'GET /health/ready': pub('readiness probe'),

  'GET /i18n/overrides': self('the caller\'s organization'),
  'GET /i18n/overrides/admin': org(CONFIG, 'settings.manage'),
  'POST /i18n/overrides/admin': org(CONFIG, 'settings.manage'),
  'GET /i18n/overrides/admin/{id}': org(CONFIG, 'settings.manage'),
  'PUT /i18n/overrides/admin/{id}': org(CONFIG, 'settings.manage'),
  'DELETE /i18n/overrides/admin/{id}': org(CONFIG, 'settings.manage'),

  // CSV rows of employees name no unit (accounts are created in none, roles go
  // through UserAuthorityService); CSV rows of shifts name a schedule and a
  // department, each checked against the importer's scope.
  'POST /import/employees': unit('employee.manage'),
  'POST /import/shifts': unit('shift.manage'),


  'GET /modules': org(CONFIG, 'settings.manage'),
  'GET /modules/enabled': self('the modules of the caller\'s own organization'),
  'PUT /modules/{code}': org(CONFIG, 'settings.manage'),

  'GET /notifications': self('the caller\'s own notifications'),
  'PATCH /notifications/{id}/read': self('the caller\'s own notifications'),
  'POST /notifications/push/device-token': mod('integrations', self('the caller\'s own devices')),
  'DELETE /notifications/push/device-token': mod('integrations', self('the caller\'s own devices')),
  'GET /notifications/push/public-key': self('the caller\'s own push subscription (the server\'s public key)'),
  'POST /notifications/push/subscribe': self('the caller\'s own push subscriptions'),
  'DELETE /notifications/push/subscribe': self('the caller\'s own push subscriptions'),
  'PATCH /notifications/read-all': self('the caller\'s own notifications'),
  'GET /notifications/unread-count': self('the caller\'s own notifications'),

  'GET /on-call/me': mod('on_call', self('the caller\'s own on-call duties')),
  'GET /on-call/periods': mod('on_call', filtered('schedule.read')),
  'POST /on-call/periods': mod('on_call', unit('oncall.manage')),
  'GET /on-call/periods/{id}': mod('on_call', unit('schedule.read')),
  'PUT /on-call/periods/{id}': mod('on_call', unit('oncall.manage')),
  'DELETE /on-call/periods/{id}': mod('on_call', unit('oncall.manage')),
  'POST /on-call/periods/{id}/assign': mod('on_call', unit('oncall.manage')),
  'DELETE /on-call/periods/{id}/assign/{userId}': mod('on_call', unit('oncall.manage')),
  'GET /on-call/periods/{id}/assignments': mod('on_call', unit('schedule.read')),

  'GET /org/authority': mod('governance', self('who has authority over the caller')),
  'GET /org/authority/{userId}': mod('governance', h(owned('the person themselves, or org_unit.read over a unit they belong to'), 'org_unit.read')),
  'GET /org/history': mod('governance', self('the caller\'s own history')),
  'GET /org/history/{userId}': mod('governance', h(owned('the person themselves, or org_unit.read over a unit they belong to'), 'org_unit.read')),
  'GET /org/manager-chain': self('the caller\'s own superiors'),
  'GET /org/manager-chain/{userId}': h(owned('the person themselves, or org_unit.read over a unit they belong to'), 'org_unit.read'),
  'GET /org/loans': mod('loans', h({ requires: [], owner: 'own loans; loan.approve sees loans touching their scope', scope: 'filtered' }, 'loan.approve')),
  'POST /org/loans': mod('loans', unit('loan.request')),
  'POST /org/loans/{id}/approve': mod('loans', unit('loan.approve')),
  'POST /org/loans/{id}/reject': mod('loans', unit('loan.approve')),
  'POST /org/loans/{id}/cancel': mod('loans', owned('the requester, or loan.approve over the receiving unit once it is approved')),
  'GET /org/units': shared('the org tree is how anyone finds their way around the organization', 'org_unit.read'),
  'POST /org/units': org('reshapes the org tree every scope is computed from', 'org_unit.manage'),
  'GET /org/units/tree': shared('the org tree is how anyone finds their way around the organization', 'org_unit.read'),
  'GET /org/units/{id}': shared('one node of the org tree', 'org_unit.read'),
  'PUT /org/units/{id}': org('reshapes the org tree every scope is computed from', 'org_unit.manage'),
  'DELETE /org/units/{id}': org('reshapes the org tree every scope is computed from', 'org_unit.manage'),
  'GET /org/units/{id}/holidays': shared('the public holidays of a place, no secret to anyone who sees the org tree', 'org_unit.read'),
  'POST /org/units/{id}/holidays': org('a holiday of a unit holds for every unit below; org_unit.manage is organization-wide', 'org_unit.manage'),
  'DELETE /org/holidays/{id}': org('a holiday of a unit holds for every unit below; org_unit.manage is organization-wide', 'org_unit.manage'),
  'GET /org/units/{id}/members': unit('org_unit.read'),
  'GET /org/units/{id}/members/detailed': unit('org_unit.read'),
  'POST /org/units/{id}/members': unit('employee.manage'),
  'DELETE /org/units/{id}/members/{userId}': unit('employee.manage'),
  'PATCH /org/units/{id}/members/{userId}/primary': unit('employee.manage'),

  'GET /pending-approvals': self('approvals the caller is resolved to decide'),
  'GET /pending-approvals/count': self('approvals the caller is resolved to decide'),
  'POST /pending-approvals/{id}/approve': self('the resolved approver only'),
  'POST /pending-approvals/{id}/reject': self('the resolved approver only'),
  'POST /pending-approvals/{id}/keep': self('the resolved approver only'),
  'POST /pending-approvals/{id}/delegate': self('the resolved approver only'),
  'POST /pending-approvals/{id}/open-to-structure': self('the resolved approver only'),
  'GET /pending-approvals/{id}/chain': self('the resolved approver only'),

  'GET /permissions': org(RBAC, 'role.manage'),
  'GET /policies': org(POLICY, 'policy.read'),
  'POST /policies': org(POLICY, 'policy.manage'),
  'GET /policies/{id}': org(POLICY, 'policy.read'),
  'PUT /policies/{id}': h(org(POLICY, 'policy.manage'), 'settings.manage'),
  'DELETE /policies/{id}': h(org(POLICY, 'policy.manage'), 'settings.manage'),
  'GET /policies/exceptions': mod('policy_exceptions', h({ requires: [], owner: 'own requests; policy.approve sees its scope', scope: 'filtered' }, 'policy.approve')),
  'POST /policies/exceptions': mod('policy_exceptions', owned('for oneself, or assignment.manage over the person\'s unit; the shift must be visible to the caller')),
  'POST /policies/exceptions/{id}/approve': mod('policy_exceptions', unit('policy.approve')),
  'POST /policies/exceptions/{id}/cancel': mod('policy_exceptions', self('the requester only')),
  'POST /policies/exceptions/{id}/reject': mod('policy_exceptions', unit('policy.approve')),
  'GET /policies/presets': org(POLICY, 'policy.read'),
  'POST /policies/presets/{code}/apply': org(POLICY, 'policy.manage'),
  'POST /policies/validate/assignment': unit('assignment.manage'),

  'GET /preferences/me': self('the caller\'s own preferences'),
  'GET /preferences/me/limits': self('the caller\'s own limits'),
  'PUT /preferences/me': self('the caller\'s own preferences'),
  'GET /preferences/me/shifts': self('the caller\'s own preferences'),
  'PUT /preferences/me/shifts': self('the caller\'s own preferences'),
  'GET /preferences/{userId}': unit('preferences.manage'),
  'PUT /preferences/{userId}': unit('preferences.manage'),

  'GET /reports/attendance-anomalies': filtered('report.read'),
  'GET /reports/compliance-violations-trend': filtered('report.read'),
  'GET /reports/cost-by-department': filtered('report.read'),
  'GET /reports/cost-by-department/export': filtered('report.read'),
  'GET /reports/fairness/{scheduleId}': unit('report.read'),
  'GET /reports/fairness/{scheduleId}/export': unit('report.read'),
  'GET /reports/hours-worked': unit('report.read'),
  'GET /reports/hours-worked/export': unit('report.read'),

  'GET /responsibility-rules': mod('governance', org(RESPONSIBILITY, 'responsibility.read')),
  'POST /responsibility-rules': mod('governance', org(RESPONSIBILITY, 'responsibility.manage')),
  'GET /responsibility-rules/{id}': mod('governance', org(RESPONSIBILITY, 'responsibility.read')),
  'PUT /responsibility-rules/{id}': mod('governance', org(RESPONSIBILITY, 'responsibility.manage')),
  'DELETE /responsibility-rules/{id}': mod('governance', org(RESPONSIBILITY, 'responsibility.manage')),
  'GET /responsibility-rules/{id}/conflicts': mod('governance', org(RESPONSIBILITY, 'responsibility.read')),
  'POST /responsibility-rules/bulk': mod('governance', org(RESPONSIBILITY, 'responsibility.manage')),
  'GET /responsibility-rules/matrix': mod('governance', org(RESPONSIBILITY, 'responsibility.read')),
  'GET /responsibility-rules/my-responsibilities': mod('governance', self('the caller\'s own responsibilities')),
  'GET /responsibility-rules/options': mod('governance', org(RESPONSIBILITY, 'responsibility.read')),
  'GET /responsibility-rules/resolve': mod('governance', org(RESPONSIBILITY, 'responsibility.read')),

  'GET /roles': org(RBAC, 'role.manage'),
  'POST /roles': org(RBAC, 'role.manage'),
  'GET /roles/{id}': org(RBAC, 'role.manage'),
  'PUT /roles/{id}': org(RBAC, 'role.manage'),
  'DELETE /roles/{id}': org(RBAC, 'role.manage'),
  'GET /roles/{id}/timeline': mod('governance', org(RBAC, 'role.manage')),
  'POST /roles/bulk-assign': org(RBAC, 'role.manage'),
  'GET /roles/users/{userId}': org(RBAC, 'role.manage'),
  'POST /roles/users/{userId}': org(RBAC, 'role.manage'),
  'DELETE /roles/users/{userId}/{roleId}': org(RBAC, 'role.manage'),
  'GET /roles/users/{userId}/timeline': mod('governance', org(RBAC, 'role.manage')),

  'GET /schedules': filtered('schedule.read'),
  'POST /schedules': unit('schedule.manage'),
  'GET /schedules/{id}': unit('schedule.read'),
  'PUT /schedules/{id}': unit('schedule.manage'),
  'DELETE /schedules/{id}': unit('schedule.manage'),
  'PATCH /schedules/{id}/archive': unit('schedule.manage'),
  'POST /schedules/{id}/duplicate': unit('schedule.manage'),
  'POST /schedules/{id}/generate': unit('schedule.optimize'),
  'GET /schedules/{id}/optimization': unit('schedule.optimize'),
  'DELETE /schedules/{id}/optimization': unit('schedule.optimize'),
  'GET /schedules/{id}/predecessor-candidates': unit('schedule.read'),
  'PATCH /schedules/{id}/publish': unit('schedule.publish'),
  'GET /schedules/{id}/replan-proposals': unit('schedule.optimize'),
  'POST /schedules/{id}/replan-proposals/{proposalId}/apply': unit('schedule.publish'),
  'POST /schedules/{id}/replan-proposals/{proposalId}/reject': unit('schedule.publish'),
  'GET /schedules/{id}/shifts': unit('schedule.read'),
  'POST /schedules/{id}/shifts/from-template': unit('shift.manage'),
  'GET /schedules/{id}/soft-rule-breaches': unit('schedule.optimize'),
  'GET /schedules/department/{departmentId}': unit('schedule.read'),
  'GET /schedules/user/{userId}': owned('the user themselves, or schedule.manage over a unit they belong to'),

  'GET /settings': org(CONFIG, 'settings.manage'),
  'GET /settings/{category}/{key}': org(CONFIG, 'settings.manage'),
  'PUT /settings/{category}/{key}': h(org(CONFIG), 'settings.manage'),
  'POST /settings/{category}/{key}/reset': h(org(CONFIG), 'settings.manage'),
  'GET /settings/category/{category}': org(CONFIG, 'settings.manage'),
  'GET /settings/currency': h(org(CONFIG)),
  'PUT /settings/currency': h(org(CONFIG), 'settings.manage'),

  'GET /shift-swap': h({ requires: [], owner: 'own swaps; shiftswap.approve sees swaps inside their scope', scope: 'filtered' }, 'shiftswap.approve'),
  'POST /shift-swap': self('the caller must own the offered assignment'),
  'GET /shift-swap/{id}': h(owned('a party to the swap, or shiftswap.approve over both units'), 'shiftswap.approve'),
  'POST /shift-swap/{id}/approve': unit('shiftswap.approve'),
  'POST /shift-swap/{id}/cancel': self('the requester only'),
  'POST /shift-swap/{id}/decline': unit('shiftswap.approve'),
  'POST /shift-swap/{id}/respond': self('the target only'),
  'GET /shift-swap/open': self('offers within the caller\'s units'),
  'POST /shift-swap/open': self('the caller must own the offered assignment'),
  'POST /shift-swap/open/{id}/cancel': self('the offerer only'),
  'POST /shift-swap/open/{id}/claim': owned('someone in the units that see the offer, giving an assignment of their own'),

  'GET /shifts': filtered('schedule.read'),
  'GET /shifts/export': filtered('schedule.read'),
  'POST /shifts': unit('shift.manage'),
  'GET /shifts/{id}': unit('schedule.read'),
  'PUT /shifts/{id}': unit('shift.manage'),
  'DELETE /shifts/{id}': unit('shift.manage'),
  'GET /shifts/department/{departmentId}': unit('schedule.read'),
  'GET /shifts/schedule/{scheduleId}': unit('schedule.read'),
  'GET /shifts/open': self('open shifts of the departments the caller belongs to'),
  'POST /shifts/{id}/take': self('the caller takes it for themselves, in a department they belong to'),
  'GET /shifts/staffing-suggestion': mod('budgets', unit('schedule.read')),
  'GET /shifts/templates': filtered('schedule.read'),
  'POST /shifts/templates': unit('shift.manage'),
  'GET /shifts/templates/{id}': unit('schedule.read'),
  'PUT /shifts/templates/{id}': unit('shift.manage'),
  'DELETE /shifts/templates/{id}': unit('shift.manage'),

  'GET /skill-gap': unit('report.read'),
  'GET /skills': shared('the skills catalog is reference data for every unit', 'employee.read'),
  'POST /skills': org('the skills catalog is organization-wide; writing it changes every unit\'s vocabulary', 'employee.manage'),
  'GET /skills/{id}': shared('the skills catalog is reference data for every unit', 'employee.read'),
  'PUT /skills/{id}': org('the skills catalog is organization-wide; writing it changes every unit\'s vocabulary', 'employee.manage'),
  'DELETE /skills/{id}': org('the skills catalog is organization-wide; writing it changes every unit\'s vocabulary', 'employee.manage'),

  'GET /sso/providers': mod('sso', org(CONFIG, 'settings.manage')),
  'POST /sso/providers': mod('sso', org(CONFIG, 'settings.manage')),
  'GET /sso/providers/{id}': mod('sso', org(CONFIG, 'settings.manage')),
  'PUT /sso/providers/{id}': mod('sso', org(CONFIG, 'settings.manage')),
  'DELETE /sso/providers/{id}': mod('sso', org(CONFIG, 'settings.manage')),
  'GET /system/info': pub('version information'),

  'GET /time-off': h({ requires: [], owner: 'own requests; timeoff.approve sees their scope', scope: 'filtered' }, 'timeoff.approve'),
  'GET /time-off/export': h({ requires: [], owner: 'own requests; timeoff.approve sees their scope', scope: 'filtered' }, 'timeoff.approve'),
  'POST /time-off': owned('a request for the caller themselves, or an absence recorded with timeoff.approve over the person\'s unit'),
  'GET /time-off/leave': owned('one\'s own leave, or timeoff.approve over the person\'s unit'),
  'GET /time-off/{id}': owned('the requester, or timeoff.approve over their unit'),
  'POST /time-off/{id}/approve': unit('timeoff.approve'),
  'POST /time-off/{id}/reject': unit('timeoff.approve'),
  'POST /time-off/{id}/cancel': self('the requester only'),
  'GET /time-off/unavailability': h({ requires: [], owner: 'own declarations; timeoff.approve sees their scope', scope: 'filtered' }, 'timeoff.approve'),
  'POST /time-off/unavailability': self('the caller\'s own declarations'),
  'DELETE /time-off/unavailability/{id}': owned('the person, or timeoff.approve over their unit'),

  'GET /timeline': filtered('timeline.read'),
  // On CONSTANT_ENDPOINTS: it returns constants, so there is no owner to name.
  'GET /timeline/sources': { requires: ['timeline.read'], scope: 'self', note: 'returns the fixed list of event sources: constants, no data about anyone' },

  'GET /users': h({ requires: [], owner: 'people in the departments the caller heads; user.read_all and settings.manage see their scope', scope: 'filtered' }, 'user.read', 'user.read_all', 'settings.manage'),
  'POST /users': unit('user.manage'),
  'GET /users/{id}': owned('the user themselves, or user.read over a unit they belong to'),
  'PUT /users/{id}': h(unit(), 'user.manage'),
  'DELETE /users/{id}': h(unit(), 'user.manage'),
  'POST /users/{id}/password-link': unit('user.manage'),
  'GET /users/{id}/export': org(PRIVACY, 'privacy.manage'),
  'POST /users/{id}/erase': org(PRIVACY, 'privacy.manage'),

  'GET /webhooks': mod('integrations', org(CONFIG, 'settings.manage')),
  'POST /webhooks': mod('integrations', org(CONFIG, 'settings.manage')),
  'PUT /webhooks/{id}': mod('integrations', org(CONFIG, 'settings.manage')),
  'DELETE /webhooks/{id}': mod('integrations', org(CONFIG, 'settings.manage')),
  'GET /webhooks/{id}/deliveries': mod('integrations', org(CONFIG, 'settings.manage')),
};

/** Mounted routes outside the versioned API (not in openapi.json), by full path. */
/**
 * `self` entries that return constants rather than anyone's data, so they name
 * no owner. Each needs its reason; any other `self` entry must name an `owner`,
 * or "self" could label an operation that reads other people's data.
 */
export const CONSTANT_ENDPOINTS: Record<string, string> = {
  'GET /timeline/sources': 'the fixed list of timeline event sources, the same for every caller',
  'GET /delegations/delegable-for-unit': 'AccessPolicy.UNIT_SCOPED_PERMISSIONS, the same for every caller',
};

export const EXTRA_OPERATIONS: Record<string, AuthzRule> = {
  'GET /metrics': pub('bearer METRICS_TOKEN when configured'),
  'GET /api/openapi.json': pub('the published API contract'),
  'GET /api/docs': pub('the published API contract'),
  'GET /api/docs-assets/swagger-init.js': pub('the published API contract'),
};
