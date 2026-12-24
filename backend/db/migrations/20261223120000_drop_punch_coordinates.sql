-- Clock-in coordinates are checked against the department's geofences and then
-- discarded: the record keeps only the fence that contained the punch (#1051).

-- migrate:up
ALTER TABLE attendance_records
    DROP COLUMN latitude,
    DROP COLUMN longitude,
    ADD COLUMN geofence_id INT NULL AFTER open_marker,
    ADD CONSTRAINT fk_attendance_geofence
        FOREIGN KEY (geofence_id) REFERENCES department_geofences(id) ON DELETE SET NULL;

-- migrate:down
-- The dropped coordinates are not recoverable.
ALTER TABLE attendance_records DROP FOREIGN KEY fk_attendance_geofence;
ALTER TABLE attendance_records
    DROP COLUMN geofence_id,
    ADD COLUMN latitude DECIMAL(10, 7) NULL AFTER clock_in,
    ADD COLUMN longitude DECIMAL(10, 7) NULL AFTER latitude;
