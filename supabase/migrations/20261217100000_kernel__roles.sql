-- Application roles (decision 0002). Passwords are set per environment outside migrations.
-- mezq_app: the server's role. No BYPASSRLS, so tenant policies always apply.
-- mezq_operator: the platform operator's role. It gets no grants on customer data.
do $$
begin
  if not exists (select from pg_roles where rolname = 'mezq_app') then
    create role mezq_app login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'mezq_operator') then
    create role mezq_operator login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
  end if;
end
$$;
