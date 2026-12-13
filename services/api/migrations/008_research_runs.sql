-- Research Reproducibility Engine: every research result is stored with its
-- question, datasets and hashes, assumptions, engine/model versions, the
-- calculation output and a content hash that can be re-verified later.

CREATE TABLE IF NOT EXISTS research_runs (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind            text NOT NULL CHECK (kind IN ('quant_analysis', 'ai_research', 'company_snapshot')),
    title           text NOT NULL,
    question        text,
    status          text NOT NULL CHECK (status IN ('completed', 'failed')),
    engine          text NOT NULL,
    engine_version  text NOT NULL,
    model_provider  text,
    model_name      text,
    prompt_version  text,
    assumptions     jsonb NOT NULL DEFAULT '{}'::jsonb,
    inputs          jsonb NOT NULL DEFAULT '{}'::jsonb,
    dataset_hashes  text[] NOT NULL DEFAULT '{}',
    calculations    jsonb NOT NULL DEFAULT '[]'::jsonb,
    result          jsonb NOT NULL DEFAULT '{}'::jsonb,
    result_hash     text NOT NULL,
    report_markdown text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    verified_at     timestamptz,
    verification_hash text,
    verification_status text
);
CREATE INDEX IF NOT EXISTS research_runs_user_idx
    ON research_runs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS research_runs_hash_idx ON research_runs (result_hash);

CREATE TABLE IF NOT EXISTS research_run_sources (
    run_id       uuid NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
    ordinal      integer NOT NULL,
    source_type  text NOT NULL,
    label        text NOT NULL,
    provider     text,
    reference    text,
    content_hash text,
    retrieved_at timestamptz,
    PRIMARY KEY (run_id, ordinal)
);
