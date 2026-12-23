-- Finished jobs were kept for ever, one row per sign-in, mail, scan and report. The purge job
-- (kernel/jobs/purge.ts, decision 0004) deletes them by age, as the application's role. The rows hold
-- identifiers and codes only, and that role could already end or requeue any of them.
grant delete on kernel.jobs to mezq_app;
