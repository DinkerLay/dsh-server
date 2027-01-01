-- 0007: Hot-Path Index Cleanup (First-Principles OLTP Append-Only Event Log)
--
-- Removes two write-amplifying indexes on `session_events` verified as unused by production queries:
--   1. `idx_session_events_search_tsv` (GIN to_tsvector): NEVER used by `searchSessions()` because
--      the query uses `COALESCE(search_text, '') ILIKE '%q%' OR to_tsvector(...) @@ ...`, forcing
--      per-user B-Tree scan via `session_meta -> session_events(session_id, seq)` regardless, while
--      adding synchronous GIN tokenization + pending-list flush stalls on every event insert.
--   2. `idx_session_events_type`: zero queries in the codebase filter `session_events` by `event_type`.
--
-- Preserves `PRIMARY KEY (session_id, seq)` for ordered reads/fencing and `idx_session_events_ts`
-- for daily inventory telemetry.

DROP INDEX IF EXISTS idx_session_events_search_tsv;
DROP INDEX IF EXISTS idx_session_events_type;
