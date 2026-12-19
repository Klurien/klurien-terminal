-- Mainnet execution authorization and venue-side order cancellation.
--
-- Real-money mainnet execution is not enabled by an environment variable.
-- An active row in mainnet_authorizations (written only by an administrator
-- through an audited endpoint) is required per user. The deployment kill
-- switch EXECUTION_MAINNET_ENABLED can only disable an authorized deployment.
--
-- The network CHECK is relaxed here so authorized mainnet intents can be
-- stored; the application guard remains the authority. order_intents keeps an
-- immutable record of what the user previewed and signed.

CREATE TABLE IF NOT EXISTS mainnet_authorizations (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope              text NOT NULL DEFAULT 'owner_operated',
    acknowledged_gates jsonb NOT NULL DEFAULT '[]'::jsonb,
    note               text,
    created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
    authorized_at      timestamptz NOT NULL DEFAULT now(),
    revoked_at         timestamptz,
    revoked_by         uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at         timestamptz NOT NULL DEFAULT now()
);

-- At most one active authorization per user.
CREATE UNIQUE INDEX IF NOT EXISTS mainnet_authorizations_active_user_idx
    ON mainnet_authorizations (user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS mainnet_authorizations_user_idx
    ON mainnet_authorizations (user_id, authorized_at DESC);

-- Drop the previous inline CHECK constraints by definition rather than by a
-- guessed auto-generated name, then reinstate named constraints.
DO $$
DECLARE
    constraint_row record;
BEGIN
    FOR constraint_row IN
        SELECT conname, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
        WHERE conrelid = 'order_intents'::regclass AND contype = 'c'
    LOOP
        IF constraint_row.definition LIKE '%network%' THEN
            EXECUTE format('ALTER TABLE order_intents DROP CONSTRAINT %I', constraint_row.conname);
        ELSIF constraint_row.definition LIKE '%order_type%' THEN
            EXECUTE format('ALTER TABLE order_intents DROP CONSTRAINT %I', constraint_row.conname);
        END IF;
    END LOOP;
END;
$$;

ALTER TABLE order_intents
    ADD CONSTRAINT order_intents_network_check CHECK (network IN ('testnet', 'mainnet')),
    ADD CONSTRAINT order_intents_order_type_check CHECK (order_type IN ('limit', 'market'));

ALTER TABLE order_intents
    ADD COLUMN IF NOT EXISTS cancel_status text
        CHECK (cancel_status IS NULL OR cancel_status IN (
            'reported_ok', 'reported_failed', 'unknown', 'confirmed_cancelled'
        )),
    ADD COLUMN IF NOT EXISTS cancel_venue_response jsonb,
    ADD COLUMN IF NOT EXISTS cancel_reported_at timestamptz,
    ADD COLUMN IF NOT EXISTS cancel_reconciled_at timestamptz;
CREATE INDEX IF NOT EXISTS order_intents_network_idx
    ON order_intents (network, created_at DESC);

-- Execution audit rows are append-only at the database level too. Application
-- code only inserts events; corrections are new events, never edits.
CREATE OR REPLACE FUNCTION prevent_execution_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only (attempted %)', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS order_intent_events_no_mutation ON order_intent_events;
CREATE TRIGGER order_intent_events_no_mutation
    BEFORE UPDATE OR DELETE ON order_intent_events
    FOR EACH ROW EXECUTE FUNCTION prevent_execution_event_mutation();
DROP TRIGGER IF EXISTS order_intent_events_no_truncate ON order_intent_events;
CREATE TRIGGER order_intent_events_no_truncate
    BEFORE TRUNCATE ON order_intent_events
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_execution_event_mutation();

DROP TRIGGER IF EXISTS wallet_link_events_no_mutation ON wallet_link_events;
CREATE TRIGGER wallet_link_events_no_mutation
    BEFORE UPDATE OR DELETE ON wallet_link_events
    FOR EACH ROW EXECUTE FUNCTION prevent_execution_event_mutation();
DROP TRIGGER IF EXISTS wallet_link_events_no_truncate ON wallet_link_events;
CREATE TRIGGER wallet_link_events_no_truncate
    BEFORE TRUNCATE ON wallet_link_events
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_execution_event_mutation();
