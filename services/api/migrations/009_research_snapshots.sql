-- Point-in-time research snapshots.
--
-- A run does not merely remember a dataset hash: it pins the exact immutable
-- bar_set it consumed. Replay reconstructs the result from that stored snapshot
-- even after live providers add new bars, which separates "the run still
-- reproduces" from "the live market moved since the run".

ALTER TABLE research_run_sources
    ADD COLUMN IF NOT EXISTS bar_set_id bigint REFERENCES bar_sets(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS research_run_sources_bar_set_idx
    ON research_run_sources (bar_set_id);

ALTER TABLE research_runs
    ADD COLUMN IF NOT EXISTS verification_detail jsonb;
