-- Closed attendance periods and the hours each person worked in them (#1030).
--
-- A row in attendance_periods is a closed period: any other range is open, so
-- there is no status column. The lines hold the hours as they were at closing,
-- so a later change to a contract or a membership cannot alter what payroll
-- received.

-- migrate:up

CREATE TABLE IF NOT EXISTS attendance_periods (
    id INT PRIMARY KEY AUTO_INCREMENT,
    org_unit_id INT NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    closed_by INT NULL,
    closed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    INDEX idx_attendance_periods_unit (org_unit_id, start_date),

    FOREIGN KEY (org_unit_id) REFERENCES org_units(id) ON DELETE RESTRICT,
    FOREIGN KEY (closed_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS attendance_period_lines (
    period_id INT NOT NULL,
    user_id INT NOT NULL,
    total_hours DECIMAL(8, 2) NOT NULL,
    overtime_hours DECIMAL(8, 2) NOT NULL,
    night_hours DECIMAL(8, 2) NOT NULL,
    sunday_hours DECIMAL(8, 2) NOT NULL,

    PRIMARY KEY (period_id, user_id),
    INDEX idx_attendance_period_lines_user (user_id),

    FOREIGN KEY (period_id) REFERENCES attendance_periods(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
);

-- migrate:down

DROP TABLE IF EXISTS attendance_period_lines;
DROP TABLE IF EXISTS attendance_periods;
