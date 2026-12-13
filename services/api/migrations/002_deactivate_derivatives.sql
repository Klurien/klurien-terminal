-- Derivatives quotes are a Milestone 3 capability and require a licensed feed.
-- Keep historical rows but remove these symbols from the active catalog.
UPDATE instruments SET active = false WHERE symbol IN ('ES=F', 'NQ=F');
