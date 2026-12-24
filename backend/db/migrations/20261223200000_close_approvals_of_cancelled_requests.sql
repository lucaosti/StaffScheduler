-- Cancelling a request used to leave its open step in the approver's inbox,
-- where it could no longer be decided (#902).

-- migrate:up
UPDATE pending_approvals pa
  LEFT JOIN time_off_requests t ON t.id = pa.time_off_request_id
  LEFT JOIN employee_loans l ON l.id = pa.employee_loan_id
  LEFT JOIN shift_swap_requests s ON s.id = pa.shift_swap_request_id
  LEFT JOIN policy_exception_requests e ON e.id = pa.policy_exception_id
   SET pa.status = 'skipped'
 WHERE pa.status = 'pending'
   AND (t.status = 'cancelled' OR l.status = 'cancelled' OR s.status = 'cancelled' OR e.status = 'cancelled');

-- migrate:down
-- A step of a cancelled request is not reopened.
SELECT 1;
