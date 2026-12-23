-- Mezq mints its own recovery links (IDN-D8, audit of December 2026): Auth's token was only as strong
-- as its 6-digit code. As the enrollment link does, only the SHA-256 of the 256-bit token is kept, on
-- the user row, with its expiry. recovery_job is the one mail job whose link counts: a job a newer
-- request replaced, or whose link was spent, mints and sends nothing. All four are cleared when the
-- link is spent and with every new credential generation, so the next request is answered at once.
alter table identity.users
  add column recovery_requested_at timestamptz(3),
  add column recovery_job uuid,
  add column recovery_token_hash text unique check (recovery_token_hash ~ '^[0-9a-f]{64}$'),
  add column recovery_token_until timestamptz(3),
  add check ((recovery_token_hash is null) = (recovery_token_until is null)),
  add check (recovery_token_hash is null or recovery_job is not null);

-- Who the platform operators are, for the notice that an organization has no administrator left who
-- can sign in (ORG-D7): the job reads the list with the operator pool. mezq_app still reads only
-- whether the user in scope is one.
create policy platform_operators_list on identity.platform_operators for select to mezq_operator using (true);
grant select (user_id) on identity.platform_operators to mezq_operator;