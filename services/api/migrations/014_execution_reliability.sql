-- Execution reliability: honest cancel outcomes and persistent execution alerts.
--
-- cancel_status gains 'filled_before_cancel': a wallet-signed cancel can be
-- accepted by the venue after the order already filled. The UI must never show
-- "reported_ok" next to a filled order.
--
-- execution_alerts is the durable inbox for reconciliation and integrity
-- anomalies. It is written by the API/background reconciler and read by
-- administrators; it is not a substitute for external paging.

DO $$
DECLARE
    constraint_row record;
BEGIN
    FOR constraint_row IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'order_intents'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%cancel_status%'
    LOOP
        EXECUTE format('ALTER TABLE order_intents DROP CONSTRAINT %I', constraint_row.conname);
    END LOOP;
END;
$$;

ALTER TABLE order_intents
    ADD CONSTRAINT order_intents_cancel_status_check
    CHECK (cancel_status IS NULL OR cancel_status IN (
        'reported_ok', 'reported_failed', 'unknown', 'confirmed_cancelled', 'filled_before_cancel'
    ));

CREATE TABLE IF NOT EXISTS execution_alerts (
    id         bigserial PRIMARY KEY,
    intent_id  uuid REFERENCES order_intents(id) ON DELETE CASCADE,
    kind       text NOT NULL,
    severity   text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    message    text NOT NULL,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- One open alert per (intent, kind): repeated reconciles update instead of
-- flooding the inbox.
CREATE UNIQUE INDEX IF NOT EXISTS execution_alerts_open_idx
    ON execution_alerts (intent_id, kind) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS execution_alerts_status_idx
    ON execution_alerts (status, created_at DESC);
