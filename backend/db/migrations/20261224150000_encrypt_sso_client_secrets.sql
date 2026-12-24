-- SSO client secrets are encrypted by the application (#976), and SQL cannot
-- encrypt the ones already stored. They are removed instead of kept readable:
-- an administrator enters each secret again. The column holds base64 of the
-- encrypted value, which is longer than the secret.

-- migrate:up

ALTER TABLE sso_providers MODIFY client_secret VARCHAR(1500) NULL;
UPDATE sso_providers SET client_secret = NULL;

-- migrate:down

UPDATE sso_providers SET client_secret = '';
ALTER TABLE sso_providers MODIFY client_secret VARCHAR(255) NOT NULL;
