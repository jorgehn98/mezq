-- The knowledge pipeline runs from `clean` (T13, DOC-D9): a clean version waits for its queued
-- extraction and now counts against the organization's pipeline (DOC-D5), so the index that serves
-- that count covers it too.
drop index documents.versions_in_progress_idx;
create index versions_in_progress_idx on documents.versions (organization_id)
  where state in ('uploading', 'receiving', 'scanning', 'clean', 'extracting', 'indexing');
