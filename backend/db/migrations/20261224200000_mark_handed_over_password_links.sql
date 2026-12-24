-- Whether a password link was handed to a person rather than emailed to its
-- owner: such a link stops working when the account gains a role (#1299).

-- migrate:up
-- TRUE by default: a link whose origin is not known, written before this
-- migration or by the previous version, is cancelled too.
ALTER TABLE password_tokens
    ADD COLUMN handed_over BOOLEAN NOT NULL DEFAULT TRUE;

-- migrate:down
ALTER TABLE password_tokens
    DROP COLUMN handed_over;
