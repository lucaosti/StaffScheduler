-- Export and erasure of a person's data, and how long records are kept (#1036).

-- migrate:up
-- Set once: the account is anonymous for good and cannot be used again.
ALTER TABLE users ADD COLUMN erased_at TIMESTAMP NULL;

-- Nothing reads it, and it holds everything the identity provider said about a person.
ALTER TABLE sso_identities DROP COLUMN raw_profile;

INSERT IGNORE INTO permissions (code, resource, action, description) VALUES
('privacy.manage', 'privacy', 'manage', 'Export and erase the personal data of anyone');

INSERT IGNORE INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = 'privacy.manage'
 WHERE r.name = 'Administrator';

-- 0 keeps everything, so upgrading deletes nothing.
INSERT IGNORE INTO system_settings (category, `key`, value, type, default_value, description, is_editable) VALUES
('privacy', 'notifications_months', '0', 'number', '0', 'Months to keep notifications and the messages already sent; 0 keeps them', TRUE),
('privacy', 'attendance_months', '0', 'number', '0', 'Months to keep attendance records of closed periods; 0 keeps them', TRUE),
('privacy', 'time_off_months', '0', 'number', '0', 'Months to keep decided time-off requests after their last day; 0 keeps them', TRUE);

-- migrate:down
DELETE FROM system_settings WHERE category = 'privacy';

DELETE rp FROM role_permissions rp
  JOIN permissions p ON p.id = rp.permission_id
 WHERE p.code = 'privacy.manage';
DELETE FROM permissions WHERE code = 'privacy.manage';

-- The dropped profiles are not recoverable.
ALTER TABLE sso_identities ADD COLUMN raw_profile JSON NULL AFTER subject_id;

ALTER TABLE users DROP COLUMN erased_at;
