-- The unpaid break of a shift, taken out of its hours (#1339).

-- migrate:up

ALTER TABLE shifts
  ADD COLUMN break_minutes SMALLINT NOT NULL DEFAULT 0 AFTER end_time,
  ADD CONSTRAINT chk_shift_break CHECK (break_minutes >= 0);
ALTER TABLE shift_templates
  ADD COLUMN break_minutes SMALLINT NOT NULL DEFAULT 0 AFTER end_time,
  ADD CONSTRAINT chk_template_break CHECK (break_minutes >= 0);

-- migrate:down

ALTER TABLE shift_templates DROP CONSTRAINT chk_template_break, DROP COLUMN break_minutes;
ALTER TABLE shifts DROP CONSTRAINT chk_shift_break, DROP COLUMN break_minutes;
