-- The Modules page shows this text, and the payroll provider is gone (#1214).

-- migrate:up
UPDATE modules SET description = 'Webhooks and native push' WHERE code = 'integrations';

-- migrate:down
UPDATE modules SET description = 'Payroll provider, webhooks and native push' WHERE code = 'integrations';
