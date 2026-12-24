-- migrate:up

-- When a person would rather work, or rather not: a weekday and a time of day,
-- not a shift template, because a template belongs to one department.
-- Not columns of user_preferences: a row there also carries working-time
-- limits, and stating a preference must not set any.
-- Nothing reads user_preferences.preferred_shifts and avoid_shifts any more.
-- They stay, because the previous version writes them while it still runs.
CREATE TABLE user_shift_preferences (
    user_id INT NOT NULL,
    weekday TINYINT NOT NULL,  -- of the day the shift starts; 0 is Sunday
    time_of_day ENUM('morning', 'afternoon', 'night') NOT NULL,
    wish ENUM('preferred', 'avoided') NOT NULL,

    PRIMARY KEY (user_id, weekday, time_of_day),
    CONSTRAINT chk_shift_preference_weekday CHECK (weekday BETWEEN 0 AND 6),

    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- migrate:down
DROP TABLE IF EXISTS user_shift_preferences;
