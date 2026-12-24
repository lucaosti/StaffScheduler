-- migrate:up

-- Nothing reads these two. The previous version falls back to 'monthly' without
-- the first and never reads the second.
DELETE FROM system_settings
 WHERE (category, `key`) IN (('general', 'time_period'), ('scheduling', 'max_shifts_per_week'));

-- These are read but had no row, so nobody could find or change them. A value
-- somebody already stored stays.
INSERT IGNORE INTO system_settings (category, `key`, value, type, default_value, description, is_editable) VALUES
('scheduling', 'max_hours_per_week', '40', 'number', '40', 'Most hours in seven days for a person without a contract, preference or policy that says otherwise', TRUE),
('scheduling', 'max_consecutive_days', '5', 'number', '5', 'Most working days in a row for a person without a contract, preference or policy that says otherwise', TRUE),
('attendance', 'late_clock_in_grace_minutes', '10', 'number', '10', 'Minutes after the start of a shift before a clock-in is reported as late', TRUE),
('attendance', 'early_clock_out_grace_minutes', '10', 'number', '10', 'Minutes before the end of a shift within which a clock-out is not reported as early', TRUE);

UPDATE system_settings
   SET description = 'Currency of every amount in the application (ISO 4217 code)'
 WHERE category = 'general' AND `key` = 'currency';

-- migrate:down

UPDATE system_settings
   SET description = 'Default currency for the application (EUR or USD)'
 WHERE category = 'general' AND `key` = 'currency';

DELETE FROM system_settings
 WHERE (category, `key`) IN (
   ('scheduling', 'max_hours_per_week'),
   ('scheduling', 'max_consecutive_days'),
   ('attendance', 'late_clock_in_grace_minutes'),
   ('attendance', 'early_clock_out_grace_minutes')
 );

INSERT IGNORE INTO system_settings (category, `key`, value, type, default_value, description, is_editable) VALUES
('general', 'time_period', 'monthly', 'string', 'monthly', 'Default time period for scheduling (monthly, weekly, daily)', TRUE),
('scheduling', 'max_shifts_per_week', '5', 'number', '5', 'Maximum number of shifts an employee can work per week', TRUE);
