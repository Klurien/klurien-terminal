-- M6 Quant Lab runs use the same immutable research-run store as quant
-- analyses and company snapshots. Extend the kind check forward-only so
-- existing rows and constraints remain valid.

ALTER TABLE research_runs
    DROP CONSTRAINT IF EXISTS research_runs_kind_check;

ALTER TABLE research_runs
    ADD CONSTRAINT research_runs_kind_check
    CHECK (kind IN ('quant_analysis', 'ai_research', 'company_snapshot', 'quant_lab'));
