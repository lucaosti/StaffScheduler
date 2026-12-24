-- migrate:up

-- The hours away of an absence that takes a part of one day; NULL for whole days.
ALTER TABLE time_off_requests
  ADD COLUMN start_time TIME NULL AFTER end_date,
  ADD COLUMN end_time TIME NULL AFTER start_time;
ALTER TABLE user_unavailability
  ADD COLUMN start_time TIME NULL AFTER end_date,
  ADD COLUMN end_time TIME NULL AFTER start_time;

-- Valid for the unit and every unit below it.
CREATE TABLE public_holidays (
  id INT PRIMARY KEY AUTO_INCREMENT,
  org_unit_id INT NOT NULL,
  date DATE NOT NULL,
  name VARCHAR(100) NOT NULL,
  UNIQUE KEY unique_unit_holiday (org_unit_id, date),
  FOREIGN KEY (org_unit_id) REFERENCES org_units(id) ON DELETE CASCADE
);

-- Vacation days a year, from `year` until a row with a later one.
CREATE TABLE leave_entitlements (
  user_id INT NOT NULL,
  year SMALLINT NOT NULL,
  days DECIMAL(4, 1) NOT NULL,
  PRIMARY KEY (user_id, year),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- migrate:down

DROP TABLE leave_entitlements;
DROP TABLE public_holidays;
ALTER TABLE user_unavailability DROP COLUMN end_time, DROP COLUMN start_time;
ALTER TABLE time_off_requests DROP COLUMN end_time, DROP COLUMN start_time;
