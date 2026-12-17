-- Identity for T08 (IDN-D14, IDN-D15). The operator console reads users' name and email, column
-- by column. Enrolling TOTP needs proof that the user reads the account's mailbox: a session gets
-- it from an accepted invitation or from a single-use link mailed to the user, whose SHA-256 is
-- kept on the user row with its expiry and the job that minted it.
grant usage on schema identity to mezq_operator;
grant select (id, email, display_name) on identity.users to mezq_operator;

alter table identity.sessions add column mailbox_proven boolean not null default false;

alter table identity.users
  add column enroll_token_hash text unique check (enroll_token_hash ~ '^[0-9a-f]{64}$'),
  add column enroll_token_until timestamptz(3),
  add column enroll_token_job uuid,
  -- When the user last asked for a new link: the ten-minute interval holds even before it is mailed.
  add column enroll_link_requested_at timestamptz(3),
  add check ((enroll_token_hash is null) = (enroll_token_until is null)),
  add check ((enroll_token_hash is null) = (enroll_token_job is null));