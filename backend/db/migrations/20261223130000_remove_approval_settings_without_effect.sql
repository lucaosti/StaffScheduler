-- migrate:up

DROP TABLE approval_matrix;

ALTER TABLE approval_workflows DROP COLUMN require_all;

-- No feature ever started these workflows; only a change request naming the
-- same type could have attached an approval to one. workflow_id has no
-- cascade, so those rows go first.
DELETE pa
  FROM pending_approvals pa
  JOIN approval_workflows w ON w.id = pa.workflow_id
 WHERE w.change_type IN ('Loan.Cancel', 'Policy.Create', 'Policy.Update', 'Schedule.Publish',
                         'Schedule.Override', 'OrgUnit.Update', 'Membership.Update');
DELETE FROM approval_workflows
 WHERE change_type IN ('Loan.Cancel', 'Policy.Create', 'Policy.Update', 'Schedule.Publish',
                       'Schedule.Override', 'OrgUnit.Update', 'Membership.Update');

-- migrate:down

INSERT INTO approval_workflows (change_type, description) VALUES
('Loan.Cancel',       'Loan cancellation — unit manager approval'),
('Policy.Create',     'Policy creation — administrator approval'),
('Policy.Update',     'Policy update — policy owner approval'),
('Schedule.Publish',  'Schedule publish — unit manager approval'),
('Schedule.Override', 'Schedule override — escalates up the org tree'),
('OrgUnit.Update',    'Org tree edit — administrator approval'),
('Membership.Update', 'Membership change — unit manager approval');

INSERT INTO approval_steps (workflow_id, step_order, approver_scope, escalate_after_hours)
SELECT id, 1, 'unit_manager', 48 FROM approval_workflows
 WHERE change_type IN ('Loan.Cancel', 'Schedule.Publish', 'Membership.Update');
INSERT INTO approval_steps (workflow_id, step_order, approver_scope, approver_role_id, escalate_after_hours)
SELECT id, 1, 'company_role', (SELECT id FROM roles WHERE name = 'Administrator'), 72 FROM approval_workflows
 WHERE change_type IN ('Policy.Create', 'OrgUnit.Update');
INSERT INTO approval_steps (workflow_id, step_order, approver_scope, escalate_after_hours)
SELECT id, 1, 'policy_owner', 48 FROM approval_workflows WHERE change_type = 'Policy.Update';
INSERT INTO approval_steps (workflow_id, step_order, approver_scope)
SELECT id, 1, 'unit_manager_chain' FROM approval_workflows WHERE change_type = 'Schedule.Override';

ALTER TABLE approval_workflows
  ADD COLUMN require_all BOOLEAN NOT NULL DEFAULT FALSE AFTER change_type;

CREATE TABLE approval_matrix (
    id INT PRIMARY KEY AUTO_INCREMENT,
    change_type VARCHAR(80) NOT NULL,
    approver_scope ENUM(
        'policy_owner',
        'unit_manager',
        'unit_manager_chain',
        'company_role',
        'company_user'
    ) NOT NULL,
    approver_role_id INT NULL,
    approver_user_id INT NULL,
    auto_approve_for_owner BOOLEAN NOT NULL DEFAULT TRUE,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY unique_change_type (change_type),
    INDEX idx_approval_matrix_approver_role (approver_role_id),

    FOREIGN KEY (approver_role_id) REFERENCES roles(id) ON DELETE SET NULL,
    FOREIGN KEY (approver_user_id) REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO approval_matrix (change_type, approver_scope, approver_role_id, description) VALUES
('Loan.Request',      'unit_manager',       NULL, 'Cross-department employee loans approved by the receiving unit manager'),
('Loan.Cancel',       'unit_manager',       NULL, 'Cancellation of an approved loan requires receiving unit manager approval'),
('Policy.Create',     'company_role',       (SELECT id FROM roles WHERE name = 'Administrator'), 'New policy creation goes through an administrator'),
('Policy.Update',     'policy_owner',       NULL, 'Edits to a policy require approval by the policy owner'),
('Policy.Exception',  'policy_owner',       NULL, 'Derogations to a policy require approval by its owner'),
('Schedule.Publish',  'unit_manager',       NULL, 'Publishing a schedule requires the receiving unit manager'),
('Schedule.Override', 'unit_manager_chain', NULL, 'Schedule overrides escalate up the org tree if needed'),
('OrgUnit.Update',    'company_role',       (SELECT id FROM roles WHERE name = 'Administrator'), 'Org tree edits go through an administrator'),
('Membership.Update', 'unit_manager',       NULL, 'User membership changes need the unit manager');
