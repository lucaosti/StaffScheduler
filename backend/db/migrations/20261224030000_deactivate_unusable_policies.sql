-- Policies used to be saved with any key and any value, and a value the rule
-- cannot read is not enforced: the row said active and did nothing (#1203).
-- The shapes are those of policyValues in packages/shared/src/schemas.ts.

-- migrate:up
UPDATE policies
   SET is_active = 0
 WHERE is_active = 1
   AND NOT COALESCE(CASE
     WHEN policy_key IN ('min_rest_hours', 'max_hours_week') THEN JSON_SCHEMA_VALID(
       '{"type":"object","required":["hours"],"properties":{"hours":{"type":"number","minimum":0,"exclusiveMinimum":true,"maximum":168}}}',
       policy_value)
     WHEN policy_key = 'max_consecutive_days' THEN JSON_SCHEMA_VALID(
       '{"type":"object","required":["days"],"properties":{"days":{"type":"integer","minimum":1,"maximum":31}}}',
       policy_value)
     WHEN policy_key = 'skill_required' THEN JSON_SCHEMA_VALID(
       '{"type":"object","required":["skillIds"],"properties":{"skillIds":{"type":"array","minItems":1,"items":{"type":"integer","minimum":1}}}}',
       policy_value)
     -- Enforced whatever its value is.
     WHEN policy_key = 'manual_assignment_locked' THEN 1
   END, 0);

-- migrate:down
-- Nothing records which rows this switched off, and switched on they would do nothing.
SELECT 1;
