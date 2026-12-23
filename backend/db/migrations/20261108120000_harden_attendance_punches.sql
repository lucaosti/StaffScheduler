-- One open attendance record per user (#851), and where a punch was made (#978).
--
-- MySQL has no partial unique index: `open_marker` is 1 while a record is open
-- and NULL once closed, and a UNIQUE key admits any number of NULLs.
--
-- Existing duplicates are closed first, or adding the key would fail. The newest
-- open record stays open; older ones close at their own clock_in, so they add no
-- hours, and a note tells the reviewer why.

-- migrate:up
UPDATE attendance_records ar
  JOIN (
    SELECT id,
           ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY clock_in DESC, id DESC) AS open_rank
      FROM attendance_records
     WHERE clock_out IS NULL
  ) ranked ON ranked.id = ar.id AND ranked.open_rank > 1
   SET ar.clock_out = ar.clock_in,
       ar.notes = CONCAT_WS('\n', ar.notes,
         'Closed at its clock-in time by a schema migration: a newer open record existed for this user (duplicate clock-in).');

ALTER TABLE attendance_records
    ADD COLUMN open_marker TINYINT GENERATED ALWAYS AS (IF(clock_out IS NULL, 1, NULL)) STORED AFTER clock_out,
    ADD COLUMN source ENUM('self', 'kiosk') NOT NULL DEFAULT 'self' AFTER longitude,
    ADD COLUMN kiosk_device_id INT NULL AFTER source,
    ADD UNIQUE KEY uq_attendance_one_open (user_id, open_marker),
    ADD CONSTRAINT fk_attendance_kiosk_device
        FOREIGN KEY (kiosk_device_id) REFERENCES kiosk_devices(id) ON DELETE SET NULL;

-- migrate:down
-- Records closed by the up migration stay closed: reopening them would bring
-- back the double-counted hours.
ALTER TABLE attendance_records DROP FOREIGN KEY fk_attendance_kiosk_device;
ALTER TABLE attendance_records
    DROP INDEX uq_attendance_one_open,
    DROP COLUMN kiosk_device_id,
    DROP COLUMN source,
    DROP COLUMN open_marker;
