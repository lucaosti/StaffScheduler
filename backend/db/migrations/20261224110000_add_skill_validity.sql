-- Certifications lapse (#1057): a skill can state the days it holds, both ends
-- included. NULL leaves that end open, as every skill already recorded is.

-- migrate:up

ALTER TABLE user_skills
    ADD COLUMN valid_from DATE NULL,
    ADD COLUMN valid_until DATE NULL,
    ADD COLUMN expiry_notified_for DATE NULL
        COMMENT 'The valid_until its holder was last warned about; a renewal differs from it',
    ADD INDEX idx_user_skills_valid_until (valid_until);

-- migrate:down

ALTER TABLE user_skills
    DROP INDEX idx_user_skills_valid_until,
    DROP COLUMN expiry_notified_for,
    DROP COLUMN valid_until,
    DROP COLUMN valid_from;
