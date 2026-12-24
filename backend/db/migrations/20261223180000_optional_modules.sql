-- migrate:up

-- The core has no switches (#736): only optional features are modules, and
-- each is off until an administrator turns it on. Deleting a module cascades to
-- its rows in organization_module_overrides.
DELETE FROM modules;
INSERT INTO modules (code, name, description, is_enabled) VALUES
('on_call',           'On-Call',            'On-call periods and their assignments', FALSE),
('loans',             'Employee Loans',     'Lending employees between org units', FALSE),
('policy_exceptions', 'Policy Exceptions',  'Requesting and approving exceptions to a policy', FALSE),
('kiosk',             'Kiosk and Geofence', 'Shared punch devices and location-bound clock-in', FALSE),
('budgets',           'Budgets',            'Cost plans, labor cost estimates and staffing averages', FALSE),
('governance',        'Governance',         'Responsibility rules, authority view and role history', FALSE),
('sso',               'Single Sign-On',     'Sign-in through OIDC identity providers', FALSE),
('integrations',      'Integrations',       'Payroll provider, webhooks and native push', FALSE);

-- migrate:down
DELETE FROM modules;
INSERT INTO modules (code, name, description, is_enabled) VALUES
('scheduling',    'Scheduling',     'Shift scheduling, optimizer, and calendar views', TRUE),
('approvals',     'Approvals',      'Approval workflows for time-off, loans, and policy exceptions', TRUE),
('notifications', 'Notifications',  'In-app and SSE notification delivery', TRUE),
('reporting',     'Reporting',      'Reports, analytics dashboards, and data exports', TRUE),
('analytics',     'Analytics',      'Advanced workforce analytics and KPIs', TRUE),
('forecasting',   'Forecasting',    'Demand forecasting and headcount planning', TRUE),
('integrations',  'Integrations',   'Third-party HR and payroll integrations', TRUE),
('audit',         'Audit Log',      'Audit trail viewer for administrators', TRUE),
('compliance',    'Compliance',     'Compliance rules, policy engine, and exception tracking', TRUE),
('attendance',    'Attendance Tracking', 'Clock-in/clock-out punches and approval', TRUE),
('payroll',       'Payroll Cost Estimation', 'Planned vs. actual labor cost from hourly rates', TRUE);
