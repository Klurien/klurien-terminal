-- P1: non-custodial wallet links and testnet execution workflow.
-- Private keys, seed phrases and wallet signatures are never stored here.
-- Wallet ownership is proven with a single-use challenge; order intents are
-- immutable records of what the user previewed before signing in their wallet.

CREATE TABLE IF NOT EXISTS wallet_link_challenges (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    address     text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
    chain_id    bigint NOT NULL CHECK (chain_id > 0),
    nonce       text NOT NULL UNIQUE,
    message     text NOT NULL,
    expires_at  timestamptz NOT NULL,
    consumed_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_link_challenges_user_idx
    ON wallet_link_challenges (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wallet_links (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    address     text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
    chain_id    bigint NOT NULL CHECK (chain_id > 0),
    label       text,
    source      text NOT NULL DEFAULT 'browser_wallet',
    verified_at timestamptz NOT NULL,
    revoked_at  timestamptz,
    metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_links_user_idx
    ON wallet_links (user_id) WHERE revoked_at IS NULL;
-- One active Klurien user per address. Re-linking after revocation is allowed.
CREATE UNIQUE INDEX IF NOT EXISTS wallet_links_active_address_idx
    ON wallet_links (address) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS wallet_link_events (
    id             bigserial PRIMARY KEY,
    wallet_link_id uuid REFERENCES wallet_links(id) ON DELETE CASCADE,
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_type     text NOT NULL,
    payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_link_events_user_idx
    ON wallet_link_events (user_id, created_at DESC);

-- Real-money/mainnet execution is deliberately excluded at the schema level.
-- Enabling mainnet requires review-gate code changes AND a forward migration.
CREATE TABLE IF NOT EXISTS order_intents (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wallet_link_id          uuid NOT NULL REFERENCES wallet_links(id) ON DELETE RESTRICT,
    venue                   text NOT NULL,
    network                 text NOT NULL CHECK (network = 'testnet'),
    wallet_address          text NOT NULL CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
    symbol                  text NOT NULL,
    venue_asset             text,
    asset_index             integer,
    side                    text NOT NULL CHECK (side IN ('buy', 'sell')),
    order_type              text NOT NULL DEFAULT 'limit' CHECK (order_type IN ('limit')),
    time_in_force           text NOT NULL DEFAULT 'Gtc' CHECK (time_in_force IN ('Gtc', 'Ioc', 'Alo')),
    size                    numeric(28, 10) CHECK (size IS NULL OR size > 0),
    limit_price             numeric(28, 10) NOT NULL CHECK (limit_price > 0),
    requested_notional_usd  numeric(24, 8) CHECK (requested_notional_usd IS NULL OR requested_notional_usd > 0),
    notional_usd            numeric(24, 8) CHECK (notional_usd IS NULL OR notional_usd > 0),
    leverage                numeric(8, 2) CHECK (leverage IS NULL OR leverage >= 1),
    reduce_only             boolean NOT NULL DEFAULT false,
    cloid                   text NOT NULL CHECK (cloid ~ '^0x[0-9a-f]{32}$'),
    status                  text NOT NULL CHECK (status IN (
        'awaiting_signature', 'rejected', 'cancelled', 'expired', 'submitted',
        'submission_unknown', 'confirmed_open', 'confirmed_filled', 'confirmed_closed',
        'venue_rejected', 'submit_failed'
    )),
    risk_passed             boolean NOT NULL DEFAULT false,
    risk_checks             jsonb NOT NULL DEFAULT '[]'::jsonb,
    rejection_code          text,
    rejection_message       text,
    venue_metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
    action_preview          jsonb NOT NULL DEFAULT '{}'::jsonb,
    expires_at              timestamptz NOT NULL,
    venue_oid               bigint,
    venue_response          jsonb,
    reconciliation          jsonb,
    reconciled_at           timestamptz,
    submitted_at            timestamptz,
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_at              timestamptz NOT NULL DEFAULT now(),
    -- Client order ids are unique per wallet account at the venue, not globally.
    -- Scoping avoids cross-account conflicts and existence leaks.
    UNIQUE (wallet_address, cloid)
);
CREATE INDEX IF NOT EXISTS order_intents_user_idx
    ON order_intents (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS order_intents_wallet_idx
    ON order_intents (wallet_link_id);
CREATE INDEX IF NOT EXISTS order_intents_awaiting_idx
    ON order_intents (expires_at) WHERE status = 'awaiting_signature';

CREATE TABLE IF NOT EXISTS order_intent_events (
    id            bigserial PRIMARY KEY,
    intent_id     uuid NOT NULL REFERENCES order_intents(id) ON DELETE CASCADE,
    event_type    text NOT NULL,
    actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_intent_events_intent_idx
    ON order_intent_events (intent_id, id);
