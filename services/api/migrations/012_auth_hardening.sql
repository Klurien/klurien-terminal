-- P0 auth hardening: session-bound CSRF tokens and an append-only admin audit log.
--
-- sessions.csrf_token is a random token issued with the session cookie. It is
-- required in the X-CSRF-Token header for cookie-authenticated state-changing
-- requests. It is not a bearer credential on its own: the httpOnly session
-- cookie remains required (and its stored form is only a SHA-256 hash).
--
-- admin_audit_events is append-only: application code only inserts rows and a
-- trigger rejects UPDATE, DELETE and TRUNCATE. Actor and target emails are
-- snapshotted so events remain readable. Foreign keys deliberately use the
-- default RESTRICT behavior so a referenced account cannot be deleted out from
-- under the log.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS csrf_token text;

CREATE TABLE IF NOT EXISTS admin_audit_events (
    id             bigserial PRIMARY KEY,
    actor_user_id  uuid REFERENCES users(id),
    actor_email    text NOT NULL,
    action         text NOT NULL,
    target_user_id uuid REFERENCES users(id),
    target_email   text,
    payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
    request_id     text,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_events_created_idx
    ON admin_audit_events (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS admin_audit_events_target_idx
    ON admin_audit_events (target_user_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_admin_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'admin_audit_events is append-only (attempted %)', TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS admin_audit_events_no_mutation ON admin_audit_events;
CREATE TRIGGER admin_audit_events_no_mutation
    BEFORE UPDATE OR DELETE ON admin_audit_events
    FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_mutation();

DROP TRIGGER IF EXISTS admin_audit_events_no_truncate ON admin_audit_events;
CREATE TRIGGER admin_audit_events_no_truncate
    BEFORE TRUNCATE ON admin_audit_events
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_admin_audit_mutation();
