-- The open approvals are few among all those ever decided (#1356).

-- migrate:up

ALTER TABLE pending_approvals ADD INDEX idx_pending_approvals_status (status);

-- migrate:down

ALTER TABLE pending_approvals DROP INDEX idx_pending_approvals_status;
