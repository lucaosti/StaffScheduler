-- One grant of a role per person and scope, organization-wide grants included.
-- NULL never equals NULL in a UNIQUE key, so granting an unscoped role again
-- added a second row and left the first one's expiry in force.

-- migrate:up

-- The latest grant is the one an administrator meant to replace the others.
DELETE older FROM user_roles older
  JOIN user_roles newer
    ON newer.user_id = older.user_id
   AND newer.role_id = older.role_id
   AND newer.scope_org_unit_id IS NULL
   AND newer.id > older.id
 WHERE older.scope_org_unit_id IS NULL;

ALTER TABLE user_roles
  ADD COLUMN scope_key INT AS (COALESCE(scope_org_unit_id, 0)) STORED,
  DROP INDEX unique_user_role_scope,
  ADD UNIQUE KEY unique_user_role_scope (user_id, role_id, scope_key);

-- migrate:down
ALTER TABLE user_roles
  DROP INDEX unique_user_role_scope,
  DROP COLUMN scope_key,
  ADD UNIQUE KEY unique_user_role_scope (user_id, role_id, scope_org_unit_id);
