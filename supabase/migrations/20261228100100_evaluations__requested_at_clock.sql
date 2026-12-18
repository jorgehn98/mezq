-- One clock for what a QA review record filters by its submission's instant (REV-D4, T27): an
-- evaluation's requested_at is the database clock read when the row is inserted, which request()
-- does after beginEvaluation locked the case, truncated to milliseconds as timestamptz(3) keeps it
-- (as the rules' instant, CAS-D9). It was now(), the transaction's start, which comes before the
-- case's lock: a request that waited behind a submission of the QA review could carry an instant
-- before that submission's although it happened after it.
alter table evaluations.evaluations alter column requested_at set default date_trunc('milliseconds', clock_timestamp());
