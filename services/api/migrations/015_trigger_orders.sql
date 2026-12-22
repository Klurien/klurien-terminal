-- Trigger orders (take-profit / stop-loss) built on the immutable order-intent
-- lifecycle.
--
-- A trigger intent is always reduce-only: it can close (part of) an existing
-- position, never open or increase exposure. `limit_price` stores the
-- worst acceptable execution price for the market-on-trigger action;
-- `trigger_px` is the mark price at which the venue triggers it and
-- `trigger_kind` distinguishes take-profit from stop-loss.

DO $$
DECLARE
    constraint_row record;
BEGIN
    FOR constraint_row IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'order_intents'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%order_type%'
    LOOP
        EXECUTE format('ALTER TABLE order_intents DROP CONSTRAINT %I', constraint_row.conname);
    END LOOP;
END;
$$;

ALTER TABLE order_intents
    ADD CONSTRAINT order_intents_order_type_check
    CHECK (order_type IN ('limit', 'market', 'trigger'));

ALTER TABLE order_intents
    ADD COLUMN IF NOT EXISTS trigger_kind text,
    ADD COLUMN IF NOT EXISTS trigger_px numeric(28, 10),
    ADD COLUMN IF NOT EXISTS trigger_is_market boolean;

ALTER TABLE order_intents
    DROP CONSTRAINT IF EXISTS order_intents_trigger_fields_check;

ALTER TABLE order_intents
    ADD CONSTRAINT order_intents_trigger_fields_check CHECK (
        (
            order_type = 'trigger'
            AND reduce_only
            AND trigger_kind IN ('tp', 'sl')
            AND trigger_px IS NOT NULL
            AND trigger_px > 0
            AND trigger_is_market IS NOT NULL
        )
        OR (
            order_type <> 'trigger'
            AND trigger_kind IS NULL
            AND trigger_px IS NULL
            AND trigger_is_market IS NULL
        )
    );

CREATE INDEX IF NOT EXISTS order_intents_trigger_idx
    ON order_intents (user_id, created_at DESC) WHERE order_type = 'trigger';
