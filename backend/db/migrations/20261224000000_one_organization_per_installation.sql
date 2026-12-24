-- One installation serves one organization (#1059), so nothing is selected by a
-- typed organization name any more: the columns and the per-organization module
-- switches go.
--
-- WHY IT REFUSES SEVERAL NAMES. Merging the settings of two organizations is a
-- decision for a person. DOCUMENTATION.md ("Upgrading to one organization per
-- installation") says how to find the names and settle on one.

-- migrate:up

-- MySQL has no plain statement that raises an error, so the count of names in
-- use is written to a table that accepts one at most.
CREATE TEMPORARY TABLE IF NOT EXISTS organization_names_in_use (
  names INT NOT NULL,
  CONSTRAINT several_organization_names_are_in_use CHECK (names <= 1)
);
INSERT INTO organization_names_in_use
SELECT COUNT(DISTINCT NULLIF(organization_name, '')) FROM (
  SELECT organization_name FROM users
  UNION ALL SELECT organization_name FROM organization_module_overrides
  UNION ALL SELECT organization_name FROM employee_field_policies
  UNION ALL SELECT organization_name FROM translation_overrides
  UNION ALL SELECT organization_name FROM webhook_subscriptions
  UNION ALL SELECT organization_name FROM sso_providers
) AS used;
DROP TEMPORARY TABLE organization_names_in_use;

-- A setting made for the organization was in force over the general one.
UPDATE modules m
  JOIN organization_module_overrides o ON o.module_code = m.code
   SET m.is_enabled = o.is_enabled;
DELETE everyone
  FROM employee_field_policies everyone
  JOIN employee_field_policies named ON named.field_key = everyone.field_key AND named.org_key <> ''
 WHERE everyone.org_key = '';
DELETE everyone
  FROM translation_overrides everyone
  JOIN translation_overrides named ON named.locale = everyone.locale AND named.org_key <> ''
 WHERE everyone.org_key = '';

DROP TABLE organization_module_overrides;

ALTER TABLE employee_field_policies
  DROP INDEX unique_org_field,
  DROP COLUMN org_key,
  ADD UNIQUE KEY unique_field (field_key);
ALTER TABLE employee_field_policies DROP COLUMN organization_name;

ALTER TABLE translation_overrides
  DROP INDEX uq_translation_overrides_org_locale,
  DROP COLUMN org_key,
  ADD UNIQUE KEY uq_translation_overrides_locale (locale);
ALTER TABLE translation_overrides DROP COLUMN organization_name;

ALTER TABLE webhook_subscriptions DROP INDEX idx_org_active, DROP COLUMN organization_name;
ALTER TABLE sso_providers DROP COLUMN organization_name;
ALTER TABLE users DROP COLUMN organization_name;

-- migrate:down

CREATE TABLE organization_module_overrides (
    id INT PRIMARY KEY AUTO_INCREMENT,
    organization_name VARCHAR(120) NOT NULL,
    module_code VARCHAR(60) NOT NULL,
    is_enabled BOOLEAN NOT NULL,
    updated_by INT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_org_module (organization_name, module_code),
    FOREIGN KEY (module_code) REFERENCES modules(code) ON DELETE CASCADE,
    FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
);
ALTER TABLE users
  ADD COLUMN organization_name VARCHAR(120) NULL,
  ADD INDEX idx_organization (organization_name);
ALTER TABLE sso_providers
  ADD COLUMN organization_name VARCHAR(255) NULL,
  ADD INDEX idx_sso_providers_org (organization_name);
ALTER TABLE webhook_subscriptions
  ADD COLUMN organization_name VARCHAR(120) NOT NULL,
  ADD INDEX idx_org_active (organization_name, is_active);
ALTER TABLE translation_overrides
  ADD COLUMN organization_name VARCHAR(255) NULL,
  ADD COLUMN org_key VARCHAR(255) AS (COALESCE(organization_name, '')) STORED,
  DROP INDEX uq_translation_overrides_locale,
  ADD UNIQUE KEY uq_translation_overrides_org_locale (org_key, locale),
  ADD INDEX idx_translation_overrides_org (organization_name);
ALTER TABLE employee_field_policies
  ADD COLUMN organization_name VARCHAR(120) NULL,
  ADD COLUMN org_key VARCHAR(120) AS (COALESCE(organization_name, '')) STORED,
  DROP INDEX unique_field,
  ADD UNIQUE KEY unique_org_field (org_key, field_key),
  ADD INDEX idx_org (organization_name);
