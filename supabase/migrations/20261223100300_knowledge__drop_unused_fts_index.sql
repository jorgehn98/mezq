-- Full-text search runs as mezq_app under row level security, where `@@` (ts_match_vq, not
-- leakproof) is never an index condition: the planner reaches the scope's chunks through
-- chunks_organization_idx and matches them there, even with sequential scans off (KNW-D5, checked
-- by the EXPLAIN tests of knowledge.db.test.ts). The GIN index served no query, only writes.
drop index knowledge.chunks_search_idx;
