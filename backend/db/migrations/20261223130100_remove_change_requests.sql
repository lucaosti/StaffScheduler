-- migrate:up

-- First, so a differently named key fails before any data is deleted.
ALTER TABLE pending_approvals DROP FOREIGN KEY pending_approvals_ibfk_1;

DELETE FROM pending_approvals WHERE change_request_id IS NOT NULL;

ALTER TABLE pending_approvals
  DROP CHECK chk_pending_approval_one_entity,
  ADD CONSTRAINT chk_pending_approval_one_entity CHECK (
    (CASE WHEN time_off_request_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN employee_loan_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN shift_swap_request_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN policy_exception_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  );

ALTER TABLE pending_approvals
  DROP INDEX idx_pending_approvals_cr,
  DROP COLUMN change_request_id;

DROP TABLE change_requests;

DELETE FROM role_permissions
 WHERE permission_id IN (
   SELECT id FROM permissions WHERE code IN ('change_request.create', 'change_request.review')
 );
DELETE FROM permissions WHERE code IN ('change_request.create', 'change_request.review');

-- migrate:down

INSERT INTO permissions (code, resource, action, description) VALUES
('change_request.create', 'change_request', 'create', 'Propose a change request'),
('change_request.review', 'change_request', 'review', 'Approve, reject or apply change requests');

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r
  JOIN permissions p ON p.code IN ('change_request.create', 'change_request.review')
 WHERE r.name IN ('Administrator', 'Manager');

CREATE TABLE change_requests (
    id INT PRIMARY KEY AUTO_INCREMENT,
    change_type VARCHAR(80) NOT NULL,
    proposer_user_id INT NOT NULL,
    target_entity_type VARCHAR(60) NOT NULL,
    target_entity_id INT NULL,
    proposed_payload JSON NOT NULL,
    justification TEXT NULL,
    status ENUM('pending','approved','rejected','applied','cancelled') NOT NULL DEFAULT 'pending',
    approver_user_id INT NULL,
    approved_at TIMESTAMP NULL,
    rejected_at TIMESTAMP NULL,
    rejection_reason TEXT NULL,
    applied_at TIMESTAMP NULL,
    on_behalf_of_user_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

    INDEX idx_cr_proposer (proposer_user_id),
    INDEX idx_cr_status (status),
    INDEX idx_cr_change_type (change_type),
    INDEX idx_cr_target (target_entity_type, target_entity_id),
    INDEX idx_cr_approver (approver_user_id),
    INDEX idx_cr_created_status (created_at DESC, status),

    FOREIGN KEY (proposer_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (approver_user_id) REFERENCES users(id) ON DELETE SET NULL,
    FOREIGN KEY (on_behalf_of_user_id) REFERENCES users(id) ON DELETE SET NULL
);

ALTER TABLE pending_approvals
  ADD COLUMN change_request_id INT NULL AFTER id,
  ADD CONSTRAINT pending_approvals_ibfk_1
    FOREIGN KEY (change_request_id) REFERENCES change_requests(id) ON DELETE CASCADE,
  ADD INDEX idx_pending_approvals_cr (change_request_id, step_order);

ALTER TABLE pending_approvals
  DROP CHECK chk_pending_approval_one_entity,
  ADD CONSTRAINT chk_pending_approval_one_entity CHECK (
    (CASE WHEN change_request_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN time_off_request_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN employee_loan_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN shift_swap_request_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN policy_exception_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  );
