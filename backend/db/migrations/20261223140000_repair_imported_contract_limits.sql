-- Repairs the limits that 20260727200512 gave to the wrong people.
--
-- That migration made one contract per distinct set of limits but named it
-- after two of the three, so people with the same maximum hours and
-- consecutive days and a different minimum all got the first one's contract.
--
-- Only its own rows are touched: an assignment dated 1970-01-01 to a contract
-- nobody has edited since. A person whose preferences no longer lead to that
-- contract's name was changed later, not by the defect, and is left alone.

-- migrate:up

CREATE TEMPORARY TABLE contract_repairs AS
SELECT
    uec.id AS assignment_id,
    c.description,
    p.max_hours_per_week,
    p.min_hours_per_week,
    c.max_hours_per_day,
    p.max_consecutive_days
FROM user_employment_contracts uec
JOIN employment_contracts c ON c.id = uec.contract_id
JOIN user_preferences p ON p.user_id = uec.user_id
WHERE uec.effective_from = '1970-01-01'
  AND c.updated_at = c.created_at
  AND c.name = CONCAT('Imported ', COALESCE(p.max_hours_per_week, 40), 'h/week, ',
                      COALESCE(p.max_consecutive_days, 5), ' consecutive days')
  AND NOT (c.max_hours_per_week <=> p.max_hours_per_week
           AND c.min_hours_per_week <=> p.min_hours_per_week
           AND c.max_consecutive_days <=> p.max_consecutive_days);

INSERT INTO employment_contracts
    (name, description, max_hours_per_week, min_hours_per_week,
     max_hours_per_day, max_consecutive_days)
SELECT DISTINCT
    CONCAT('Imported weekly hours ', COALESCE(min_hours_per_week, 'unset'),
           ' to ', COALESCE(max_hours_per_week, 'unset'),
           ', consecutive days ', COALESCE(max_consecutive_days, 'unset')),
    description, max_hours_per_week, min_hours_per_week,
    max_hours_per_day, max_consecutive_days
FROM contract_repairs;

UPDATE user_employment_contracts uec
JOIN contract_repairs r ON r.assignment_id = uec.id
JOIN employment_contracts c
  ON c.name LIKE 'Imported weekly hours %'
 AND c.max_hours_per_week <=> r.max_hours_per_week
 AND c.min_hours_per_week <=> r.min_hours_per_week
 AND c.max_consecutive_days <=> r.max_consecutive_days
SET uec.contract_id = c.id;

DROP TEMPORARY TABLE contract_repairs;

-- migrate:down

-- Nothing to undo: the schema is unchanged and the old limits were wrong.
DO 0;
