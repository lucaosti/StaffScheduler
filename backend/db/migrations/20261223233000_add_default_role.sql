-- An account created without a role could sign in and see almost nothing
-- (#1180). One role is now the default for such accounts. NULL, never FALSE,
-- on every other role: a unique key ignores NULLs, so it allows one default.

-- migrate:up
ALTER TABLE roles
  ADD COLUMN is_default BOOLEAN NULL,
  ADD UNIQUE KEY unique_default_role (is_default),
  ADD CONSTRAINT default_role_is_true_or_null CHECK (is_default = TRUE);

UPDATE roles SET is_default = TRUE WHERE name = 'Employee';

-- migrate:down
ALTER TABLE roles
  DROP CHECK default_role_is_true_or_null,
  DROP COLUMN is_default;
