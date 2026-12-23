-- Whether a submission of a case ever passed (CAS-D8) is asked when an editor opens it and on each
-- save without a reason, under the case's lock: without this index it read every rule run of every
-- organization for a case that never passed.
create index rule_runs_case_passed_idx on cases.rule_runs (organization_id, case_id) where passed;
