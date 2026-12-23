-- Invitations (audit of December 2026; ORG-D5, ORG-D9):
-- - invited_name: the person's name, written by who invites. A new account is created with it, and its
--   signatures carry it; the invitee does not choose it. Null for an invitation of before.
-- - mail_job_id: the one mail job whose link counts, so an older one still retrying never replaces the
--   link of a later resend. Null for an invitation the previous version created.
-- - mail_state: what is known of its mail. `failed`: it was not sent and there is no link.
--   `unconfirmed`: it may have arrived, so its link still works.
alter table organizations.invitations
  add column invited_name text check (invited_name = btrim(invited_name) and invited_name <> '' and char_length(invited_name) <= 100),
  add column mail_job_id uuid,
  add column mail_state text not null default 'pending' check (mail_state in ('pending', 'sent', 'failed', 'unconfirmed'));
update organizations.invitations set mail_state = 'sent' where expires_at is not null or status = 'accepted';

-- The operator console shows both beside the invitation's email (ORG-D8).
grant select (invited_name, mail_state) on organizations.invitations to mezq_operator;