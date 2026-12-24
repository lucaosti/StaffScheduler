-- One-time links to set a password: self-service reset and account invitation.

-- migrate:up
CREATE TABLE IF NOT EXISTS password_tokens (
    -- One row per person: a new link replaces the outstanding one, and using a
    -- link deletes it, so "superseded" and "used" need no state of their own.
    -- The audit log keeps the history.
    user_id INT PRIMARY KEY,
    -- SHA-256 of the token; the raw value exists only in the link.
    token_hash CHAR(64) NOT NULL,
    expires_at DATETIME NOT NULL,

    UNIQUE KEY uq_password_token_hash (token_hash),

    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Set on emails that carry such a link. The outbox stores who it is for, never
-- the token: the worker creates the link when it sends the email.
ALTER TABLE email_outbox
    ADD COLUMN password_link_user_id INT NULL,
    ADD COLUMN password_link_purpose ENUM('reset', 'invitation') NULL,
    ADD CONSTRAINT fk_email_outbox_password_link_user
        FOREIGN KEY (password_link_user_id) REFERENCES users(id) ON DELETE CASCADE;

-- migrate:down
ALTER TABLE email_outbox
    DROP FOREIGN KEY fk_email_outbox_password_link_user,
    DROP COLUMN password_link_user_id,
    DROP COLUMN password_link_purpose;
DROP TABLE IF EXISTS password_tokens;
