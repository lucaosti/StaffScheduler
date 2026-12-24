-- migrate:up

-- Deleting a plan or an org unit must never erase what was approved or worked.
-- The services refuse first, with a reason; these keys are the backstop.
ALTER TABLE shift_swap_requests
  DROP FOREIGN KEY shift_swap_requests_ibfk_3,
  DROP FOREIGN KEY shift_swap_requests_ibfk_4;
ALTER TABLE shift_swap_requests
  ADD CONSTRAINT shift_swap_requests_ibfk_3
    FOREIGN KEY (requester_assignment_id) REFERENCES shift_assignments(id) ON DELETE RESTRICT,
  ADD CONSTRAINT shift_swap_requests_ibfk_4
    FOREIGN KEY (target_assignment_id) REFERENCES shift_assignments(id) ON DELETE RESTRICT;

ALTER TABLE attendance_records DROP FOREIGN KEY attendance_records_ibfk_2;
ALTER TABLE attendance_records
  ADD CONSTRAINT attendance_records_ibfk_2
    FOREIGN KEY (shift_assignment_id) REFERENCES shift_assignments(id) ON DELETE RESTRICT;

ALTER TABLE pending_approvals
  DROP FOREIGN KEY pending_approvals_ibfk_3,
  DROP FOREIGN KEY pending_approvals_ibfk_4;
ALTER TABLE pending_approvals
  ADD CONSTRAINT pending_approvals_ibfk_3
    FOREIGN KEY (employee_loan_id) REFERENCES employee_loans(id) ON DELETE RESTRICT,
  ADD CONSTRAINT pending_approvals_ibfk_4
    FOREIGN KEY (shift_swap_request_id) REFERENCES shift_swap_requests(id) ON DELETE RESTRICT;

ALTER TABLE decision_reassignments DROP FOREIGN KEY decision_reassignments_ibfk_1;
ALTER TABLE decision_reassignments
  ADD CONSTRAINT decision_reassignments_ibfk_1
    FOREIGN KEY (pending_approval_id) REFERENCES pending_approvals(id) ON DELETE RESTRICT;

ALTER TABLE org_units DROP FOREIGN KEY org_units_ibfk_1;
ALTER TABLE org_units
  ADD CONSTRAINT org_units_ibfk_1
    FOREIGN KEY (parent_id) REFERENCES org_units(id) ON DELETE RESTRICT;

ALTER TABLE user_org_units DROP FOREIGN KEY user_org_units_ibfk_2;
ALTER TABLE user_org_units
  ADD CONSTRAINT user_org_units_ibfk_2
    FOREIGN KEY (org_unit_id) REFERENCES org_units(id) ON DELETE RESTRICT;

ALTER TABLE employee_loans
  DROP FOREIGN KEY employee_loans_ibfk_2,
  DROP FOREIGN KEY employee_loans_ibfk_3;
ALTER TABLE employee_loans
  ADD CONSTRAINT employee_loans_ibfk_2
    FOREIGN KEY (from_org_unit_id) REFERENCES org_units(id) ON DELETE RESTRICT,
  ADD CONSTRAINT employee_loans_ibfk_3
    FOREIGN KEY (to_org_unit_id) REFERENCES org_units(id) ON DELETE RESTRICT;

ALTER TABLE responsibility_rules DROP FOREIGN KEY responsibility_rules_ibfk_1;
ALTER TABLE responsibility_rules
  ADD CONSTRAINT responsibility_rules_ibfk_1
    FOREIGN KEY (responsible_org_unit_id) REFERENCES org_units(id) ON DELETE RESTRICT;

-- migrate:down

ALTER TABLE shift_swap_requests
  DROP FOREIGN KEY shift_swap_requests_ibfk_3,
  DROP FOREIGN KEY shift_swap_requests_ibfk_4;
ALTER TABLE shift_swap_requests
  ADD CONSTRAINT shift_swap_requests_ibfk_3
    FOREIGN KEY (requester_assignment_id) REFERENCES shift_assignments(id) ON DELETE CASCADE,
  ADD CONSTRAINT shift_swap_requests_ibfk_4
    FOREIGN KEY (target_assignment_id) REFERENCES shift_assignments(id) ON DELETE CASCADE;

ALTER TABLE attendance_records DROP FOREIGN KEY attendance_records_ibfk_2;
ALTER TABLE attendance_records
  ADD CONSTRAINT attendance_records_ibfk_2
    FOREIGN KEY (shift_assignment_id) REFERENCES shift_assignments(id) ON DELETE SET NULL;

ALTER TABLE pending_approvals
  DROP FOREIGN KEY pending_approvals_ibfk_3,
  DROP FOREIGN KEY pending_approvals_ibfk_4;
ALTER TABLE pending_approvals
  ADD CONSTRAINT pending_approvals_ibfk_3
    FOREIGN KEY (employee_loan_id) REFERENCES employee_loans(id) ON DELETE CASCADE,
  ADD CONSTRAINT pending_approvals_ibfk_4
    FOREIGN KEY (shift_swap_request_id) REFERENCES shift_swap_requests(id) ON DELETE CASCADE;

ALTER TABLE decision_reassignments DROP FOREIGN KEY decision_reassignments_ibfk_1;
ALTER TABLE decision_reassignments
  ADD CONSTRAINT decision_reassignments_ibfk_1
    FOREIGN KEY (pending_approval_id) REFERENCES pending_approvals(id) ON DELETE CASCADE;

ALTER TABLE org_units DROP FOREIGN KEY org_units_ibfk_1;
ALTER TABLE org_units
  ADD CONSTRAINT org_units_ibfk_1
    FOREIGN KEY (parent_id) REFERENCES org_units(id) ON DELETE SET NULL;

ALTER TABLE user_org_units DROP FOREIGN KEY user_org_units_ibfk_2;
ALTER TABLE user_org_units
  ADD CONSTRAINT user_org_units_ibfk_2
    FOREIGN KEY (org_unit_id) REFERENCES org_units(id) ON DELETE CASCADE;

ALTER TABLE employee_loans
  DROP FOREIGN KEY employee_loans_ibfk_2,
  DROP FOREIGN KEY employee_loans_ibfk_3;
ALTER TABLE employee_loans
  ADD CONSTRAINT employee_loans_ibfk_2
    FOREIGN KEY (from_org_unit_id) REFERENCES org_units(id) ON DELETE CASCADE,
  ADD CONSTRAINT employee_loans_ibfk_3
    FOREIGN KEY (to_org_unit_id) REFERENCES org_units(id) ON DELETE CASCADE;

ALTER TABLE responsibility_rules DROP FOREIGN KEY responsibility_rules_ibfk_1;
ALTER TABLE responsibility_rules
  ADD CONSTRAINT responsibility_rules_ibfk_1
    FOREIGN KEY (responsible_org_unit_id) REFERENCES org_units(id) ON DELETE CASCADE;
