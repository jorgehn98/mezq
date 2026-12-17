-- A user's own access events (AUD-D3, ORG-D7). The organizations core copies the access events
-- whose subject is a user to the streams of that user's organizations, inside
-- withTenant(organization, user). This lets mezq_app read, in a scope with that user, the platform
-- events about the user's account and the user's own events about anything else, done by the user,
-- the system or the platform operator, and nothing else of the platform stream: an action an
-- organization administrator took on the account belongs to that organization's stream only.
create policy events_read_own_access on audit.events for select to mezq_app
  using (
    organization_id is null
    and actor_role in ('user', 'system', 'operator')
    and ((object_type = 'user' and object_id = nullif(current_setting('app.user_id', true), ''))
         or (actor_user_id = nullif(current_setting('app.user_id', true), '')::uuid and object_type <> 'user'))
  );