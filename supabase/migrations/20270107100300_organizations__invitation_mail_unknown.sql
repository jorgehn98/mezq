-- What the version before this one leaves in an invitation's mail_state (ORG-D5). It writes no
-- mail_job_id and never says what became of the mail, and it goes on serving between the migration and
-- the deployment, so what it mints is `unconfirmed`: the link works, and nobody knows whether it
-- arrived. This version always writes its own state.
alter table organizations.invitations alter column mail_state set default 'unconfirmed';
update organizations.invitations set mail_state = 'unconfirmed' where status = 'pending' and mail_job_id is null;
