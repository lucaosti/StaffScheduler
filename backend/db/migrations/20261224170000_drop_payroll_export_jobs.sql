-- Nothing reads the table since the payroll export is gone (#1214).

-- migrate:up

DROP TABLE payroll_export_jobs;

-- migrate:down

-- As 20260806070912 created it; its rows are not restored.
CREATE TABLE payroll_export_jobs (
    id INT PRIMARY KEY AUTO_INCREMENT,
    provider VARCHAR(40) NOT NULL,
    range_start DATE NOT NULL,
    range_end DATE NOT NULL,
    status ENUM('pending', 'sent', 'failed') NOT NULL DEFAULT 'pending',
    attempts INT NOT NULL DEFAULT 0,
    provider_reference VARCHAR(120) NULL,
    last_error TEXT NULL,
    next_attempt_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_by INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    processed_at TIMESTAMP NULL,

    INDEX idx_payroll_export_status_next_attempt (status, next_attempt_at),
    INDEX idx_payroll_export_range (range_start, range_end),

    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
);
