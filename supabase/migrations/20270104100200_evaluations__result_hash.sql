-- What people read of a completed run, its findings with their citations and its sections, has its own
-- hash (EVL-D12 in docs/decisions/evaluations.md), written with the output's when the run completes and
-- signed by the QA review's record: which quotes were verified, and where, does not follow from the
-- output. A finished run never changes (runs_finished), so neither does the hash. A run completed
-- before has none and cannot be reviewed (not valid: earlier rows are not checked).
--
-- Not compatible with the release before it: a server that does not write the hash cannot complete a
-- run any more. Nothing is in production; anywhere in use, stop the app before applying it
-- (docs/guides/deploy.md).
alter table evaluations.runs add column result_sha256 text check (result_sha256 ~ '^[0-9a-f]{64}$');
alter table evaluations.runs add constraint runs_result_sha256 check ((state = 'completed') = (result_sha256 is not null)) not valid;
grant update (result_sha256) on evaluations.runs to mezq_app;
