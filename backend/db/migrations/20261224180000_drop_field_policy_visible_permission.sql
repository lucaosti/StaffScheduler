-- Nothing ever read the permission needed to see a field (#1282). The hourly
-- rate, the one governed field that is private, has a fixed rule instead
-- (AccessPolicy.hidePrivate).

-- migrate:up
ALTER TABLE employee_field_policies DROP COLUMN visible_permission;

-- migrate:down
ALTER TABLE employee_field_policies ADD COLUMN visible_permission VARCHAR(64) NULL AFTER is_required;
