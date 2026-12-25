-- Whether people on a contract normally work at night (#1340).

-- migrate:up

ALTER TABLE employment_contracts
  ADD COLUMN night_work BOOLEAN NOT NULL DEFAULT FALSE AFTER min_days_off_per_period;

-- migrate:down

ALTER TABLE employment_contracts DROP COLUMN night_work;
