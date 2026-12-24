-- An approved exception was tied to the shift only, so it waived the rule for
-- everyone assigned to that shift (#1052). Older requests never said who they
-- were for: the approved ones keep no person and waive nothing, and the pending
-- ones are cancelled, to be filed again with one.

-- migrate:up
ALTER TABLE policy_exception_requests
  ADD COLUMN user_id INT NULL AFTER target_id,
  ADD CONSTRAINT fk_policy_exception_requests_user
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

UPDATE pending_approvals pa
  JOIN policy_exception_requests e ON e.id = pa.policy_exception_id
   SET pa.status = 'skipped'
 WHERE pa.status = 'pending' AND e.status = 'pending';
UPDATE policy_exception_requests SET status = 'cancelled' WHERE status = 'pending';

-- migrate:down
-- The cancelled requests are not reopened.
ALTER TABLE policy_exception_requests
  DROP FOREIGN KEY fk_policy_exception_requests_user,
  DROP COLUMN user_id;
