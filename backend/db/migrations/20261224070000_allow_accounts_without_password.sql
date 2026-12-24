-- An account created by an identity provider has no local password: NULL says
-- so. An invited account keeps the hash of a password nobody knows, because its
-- owner is about to choose one.

-- migrate:up
ALTER TABLE users MODIFY password_hash VARCHAR(255) NULL;

-- migrate:down
-- No password matches this value: it is not a bcrypt hash.
UPDATE users SET password_hash = 'none' WHERE password_hash IS NULL;
ALTER TABLE users MODIFY password_hash VARCHAR(255) NOT NULL;
