-- After the review of the audit's accounts branch (December 2026).
--
-- Whether someone may act for an organization is asked in the transaction that relies on it (ORG-D2),
-- also about who sent an invitation, while another person accepts it: mezq_app reads the whole operator
-- list, ids only, and no longer just whether the user in scope is on it. It still cannot write it.
drop policy platform_operators_self on identity.platform_operators;
alter policy platform_operators_list on identity.platform_operators to mezq_operator, mezq_app;

-- The job that minted the live recovery link (IDN-D8). One that finds its own link there does not know
-- whether an earlier attempt delivered it, so it mints no other that would void it.
alter table identity.users
  add column recovery_token_job uuid,
  add check (recovery_token_job is null or recovery_token_hash is not null);
