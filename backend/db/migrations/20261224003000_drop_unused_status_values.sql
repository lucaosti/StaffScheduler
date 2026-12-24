-- migrate:up

-- An on-call period is staffed when enough people are on it, so its status is
-- read from the assignments and can no longer disagree with them (#1012).
-- Nothing ever confirmed or cancelled an on-call assignment, or ended a loan.
DELETE FROM on_call_periods WHERE status = 'cancelled';
ALTER TABLE on_call_periods DROP COLUMN status;
DELETE FROM on_call_assignments WHERE status = 'cancelled';
ALTER TABLE on_call_assignments DROP COLUMN status;
UPDATE employee_loans SET status = 'approved' WHERE status = 'ended';
ALTER TABLE employee_loans
    MODIFY status ENUM('pending', 'approved', 'rejected', 'cancelled') NOT NULL DEFAULT 'pending';

-- migrate:down
ALTER TABLE employee_loans
    MODIFY status ENUM('pending', 'approved', 'rejected', 'cancelled', 'ended') NOT NULL DEFAULT 'pending';
ALTER TABLE on_call_assignments
    ADD COLUMN status ENUM('pending', 'confirmed', 'cancelled') NOT NULL DEFAULT 'pending' AFTER user_id,
    ADD INDEX idx_status (status);
ALTER TABLE on_call_periods
    ADD COLUMN status ENUM('open', 'assigned', 'cancelled') NOT NULL DEFAULT 'open' AFTER notes,
    ADD INDEX idx_status (status);
UPDATE on_call_periods p
   SET p.status = 'assigned'
 WHERE (SELECT COUNT(*) FROM on_call_assignments a WHERE a.period_id = p.id) >= p.min_staff;
