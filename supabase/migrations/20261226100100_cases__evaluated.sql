-- The evaluated state (stage E4, T21; CAS-D11 in docs/decisions/cases.md): endEvaluation moves a case
-- whose submitted revision an evaluation completed to 'evaluated' and keeps the evaluation's id.
-- An evaluated case is still submitted (its submitted revision is the head) and can be evaluated
-- again; the constraints of ready_for_evaluation extend to it. The checks below replace the unnamed
-- ones of 20261225100100_cases__core.sql, named by Postgres in their order there.
alter table cases.cases drop constraint cases_state_check;
alter table cases.cases add constraint cases_state_check
  check (state in ('draft', 'ready_for_evaluation', 'evaluated', 'withdrawn'));

-- The last completed evaluation of the head revision (an id of the evaluations core, without a
-- foreign key, decision 0012). Saving a new revision clears it; reopening keeps it, so a submission
-- of the same head knows it was evaluated before.
alter table cases.cases add column evaluation_id uuid;

-- Was: (state = 'ready_for_evaluation') = (submitted_revision_id is not null).
alter table cases.cases drop constraint cases_check1;
alter table cases.cases add constraint cases_submitted_check
  check ((state in ('ready_for_evaluation', 'evaluated')) = (submitted_revision_id is not null));

-- Was: evaluation_started_at is null or state = 'ready_for_evaluation'.
alter table cases.cases drop constraint cases_check4;
alter table cases.cases add constraint cases_evaluation_started_check
  check (evaluation_started_at is null or state in ('ready_for_evaluation', 'evaluated'));

alter table cases.cases add constraint cases_evaluated_check
  check (state <> 'evaluated' or evaluation_id is not null);

grant update (evaluation_id) on cases.cases to mezq_app;
