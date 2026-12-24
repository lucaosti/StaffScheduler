-- migrate:up

-- A request points to the approval step it is on, so that step must outlive a
-- change of the workflow. A set of steps no longer in use stays in a workflow
-- row without a change type: the unique key allows any number of those, and a
-- lookup by type, in the version still running too, never finds one.
ALTER TABLE approval_workflows MODIFY change_type VARCHAR(80) NULL;

-- migrate:down

-- Requests may point to these rows, so they stay, under a type nothing asks for.
UPDATE approval_workflows SET change_type = CONCAT('replaced:', id) WHERE change_type IS NULL;
ALTER TABLE approval_workflows MODIFY change_type VARCHAR(80) NOT NULL;
