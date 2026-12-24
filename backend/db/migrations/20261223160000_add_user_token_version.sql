-- Lets a password change or a deactivation reject the access tokens issued
-- before it. A counter instead of a timestamp: the issue time in a token has a
-- resolution of one second, so a token stolen in the same second would pass.

-- migrate:up
ALTER TABLE users ADD COLUMN token_version INT NOT NULL DEFAULT 0;

-- migrate:down
ALTER TABLE users DROP COLUMN token_version;
