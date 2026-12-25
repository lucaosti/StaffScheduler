-- The order of the shift list, so that a page reads its own rows only (#1347).
-- It starts with the date, so it takes the place of the index on the date alone.

-- migrate:up

ALTER TABLE shifts
  DROP INDEX idx_date,
  ADD INDEX idx_shifts_date_start (date, start_time);

-- migrate:down

ALTER TABLE shifts
  DROP INDEX idx_shifts_date_start,
  ADD INDEX idx_date (date);
