-- migrate:up

-- No SMS vendor was ever implemented, so no row can be enabled; a leftover
-- one would make the narrower ENUM fail.
DELETE FROM two_factor_methods WHERE method_type = 'sms';
ALTER TABLE two_factor_methods
  MODIFY COLUMN method_type ENUM('totp', 'webauthn', 'email') NOT NULL;

-- migrate:down
ALTER TABLE two_factor_methods
  MODIFY COLUMN method_type ENUM('totp', 'webauthn', 'email', 'sms') NOT NULL;
