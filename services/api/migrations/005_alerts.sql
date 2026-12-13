-- M2 increment 2: server-side alerts and an append-only event history.
-- Evaluation runs in the API process (advisory-locked), never in the browser.

CREATE TABLE IF NOT EXISTS alerts (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    symbol            text NOT NULL,
    kind              text NOT NULL CHECK (kind IN
                          ('price_above', 'price_below', 'pct_change_above', 'pct_change_below')),
    threshold         numeric(20, 8) NOT NULL CHECK (threshold > 0),
    cooldown_s        integer NOT NULL DEFAULT 300 CHECK (cooldown_s BETWEEN 30 AND 86400),
    is_active         boolean NOT NULL DEFAULT true,
    last_triggered_at timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alerts_user_idx ON alerts (user_id);
CREATE INDEX IF NOT EXISTS alerts_active_idx ON alerts (is_active) WHERE is_active;

CREATE TABLE IF NOT EXISTS alert_events (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    alert_id      uuid NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    triggered_at  timestamptz NOT NULL DEFAULT now(),
    observed_value numeric(20, 8),
    quote_price   numeric(20, 8),
    change_pct    numeric(20, 8),
    provider      text,
    message       text NOT NULL,
    delivered     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS alert_events_user_idx ON alert_events (user_id, triggered_at DESC);
CREATE INDEX IF NOT EXISTS alert_events_alert_idx ON alert_events (alert_id, triggered_at DESC);
