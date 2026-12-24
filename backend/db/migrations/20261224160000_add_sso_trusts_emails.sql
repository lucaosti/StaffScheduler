-- Some identity providers, Microsoft Entra ID among them, never say whether an
-- address is verified (#1199). An administrator may state it for a provider;
-- every existing one stays strict.

-- migrate:up

ALTER TABLE sso_providers
  ADD COLUMN trusts_emails BOOLEAN NOT NULL DEFAULT FALSE AFTER jit_provisioning_enabled;

-- migrate:down

ALTER TABLE sso_providers DROP COLUMN trusts_emails;
