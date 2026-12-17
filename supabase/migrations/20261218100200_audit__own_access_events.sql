-- A user's own access events (AUD-D3, ORG-D7). The organizations core copies the platform events
-- about a user to the streams of their organizations, inside withTenant(organization, user); this
-- lets mezq_app read, in a scope with that user, the platform events the user did or that are
-- about their account, and nothing else of the platform stream.
create policy events_read_own_access on audit.events for select to mezq_app
  using (
    organization_id is null
    and (actor_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         or (object_type = 'user' and object_id = nullif(current_setting('app.user_id', true), '')))
  );