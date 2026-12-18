-- The approval states (stage E5, T27; CAS-D12 in docs/decisions/cases.md): the reviews core moves a
-- case through them with the channels beginApproval and endApproval, nothing else does.
-- in_approval: the reviewer signed and sent the QA review; it waits for the approver.
-- review_approved: the QA review was approved and signed; only reopening (a new revision) leaves it.
-- Both stay submitted (the submitted revision is the head) and keep the evaluation they review. The
-- checks below replace those of 20261226100100_cases__evaluated.sql; cases_evaluation_started_check
-- is unchanged: no evaluation runs in either state.
alter table cases.cases drop constraint cases_state_check;
alter table cases.cases add constraint cases_state_check
  check (state in ('draft', 'ready_for_evaluation', 'evaluated', 'in_approval', 'review_approved', 'withdrawn'));

alter table cases.cases drop constraint cases_submitted_check;
alter table cases.cases add constraint cases_submitted_check
  check ((state in ('ready_for_evaluation', 'evaluated', 'in_approval', 'review_approved')) = (submitted_revision_id is not null));

alter table cases.cases drop constraint cases_evaluated_check;
alter table cases.cases add constraint cases_evaluated_check
  check (state not in ('evaluated', 'in_approval', 'review_approved') or evaluation_id is not null);
