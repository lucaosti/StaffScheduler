-- A record a reviewer adds for a person who forgot to punch was made neither
-- by the person nor at a kiosk (#1191).

-- migrate:up

ALTER TABLE attendance_records
    MODIFY COLUMN source ENUM('self', 'kiosk', 'manual') NOT NULL DEFAULT 'self';

-- migrate:down

UPDATE attendance_records SET source = 'self' WHERE source = 'manual';
ALTER TABLE attendance_records
    MODIFY COLUMN source ENUM('self', 'kiosk') NOT NULL DEFAULT 'self';
