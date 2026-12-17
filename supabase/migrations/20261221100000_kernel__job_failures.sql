-- A job that ends failed or dead must reach its core as a visible failure (decision 0014): a job
-- whose last lease expired never ran its handler again, so nothing else would tell the core.
-- failure_handled_at records that the core's failure handler ran; the worker hands it every
-- terminal job of a kind with such a handler until then. A handler that fails postpones that job
-- alone (failure_retry_after, backed off by failure_attempts), so it never holds up the others.
alter table kernel.jobs
  add column failure_handled_at timestamptz,
  add column failure_attempts integer not null default 0 check (failure_attempts >= 0),
  add column failure_retry_after timestamptz;

alter table kernel.jobs
  add constraint jobs_failure_handled_check check (failure_handled_at is null or state in ('failed', 'dead'));

create index jobs_unhandled_failures_idx on kernel.jobs (kind, updated_at)
  where state in ('failed', 'dead') and failure_handled_at is null;
