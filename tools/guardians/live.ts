import { keyOf, schemaOwners, type OwnerMap, type PolicyDeclaration, type RatchetEntry, type Violation } from './map.ts';

/**
 * Rules checked against a live database, where SQL built at runtime (`execute format`) and anything
 * applied outside the migrations show up too. The database test suite runs them on the local stack
 * after every migration, connected as the migrator. Their exceptions share ratchet.json with the
 * static rules; privilege rules key them by object and privilege.
 */
export const LIVE_RULES = [
  'live-undeclared-grant',
  'live-missing-grant',
  'live-grantable-privilege',
  'live-default-privilege',
  'live-table-without-rls',
  'live-view-without-rls',
  'live-undeclared-policy',
  'live-policy-mismatch',
  'live-missing-policy',
  'live-foreign-owner',
  'live-unowned-schema',
  'live-unowned-object',
  'live-unowned-role',
  'live-foreign-trigger',
  'live-security-definer',
  'live-platform-grant',
  'live-unlisted-extension',
] as const;

export const isLiveRule = (rule: string) => (LIVE_RULES as readonly string[]).includes(rule);

/**
 * Schemas the Supabase platform creates and manages. Mezq creates nothing in them: the
 * live-unowned-object rule fails on any object the migrator owns there, except the CLI's own
 * migration history.
 */
const PLATFORM_SCHEMAS = new Set([
  '_realtime',
  'auth',
  'extensions',
  'graphql',
  'graphql_public',
  'pgbouncer',
  'public',
  'realtime',
  'storage',
  'supabase_functions',
  'supabase_migrations',
  'vault',
]);

/** Anything that answers `query` like a pg client or pool. */
export interface Queryable {
  query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

const roleName = (column: string) => `case when ${column} = 0 then 'public' else ${column}::regrole::text end`;

// Every privilege granted on the declared schemas and their tables, sequences, views, columns and
// functions to anyone but the object's owner. A null ACL is the built-in default, which for
// functions is EXECUTE to PUBLIC.
const ACL = `
  with declared as (select unnest($1::text[]) as nspname),
  acl as (
    select 'schema ' || n.nspname as object, n.nspowner as owner, a.grantee, a.privilege_type, a.is_grantable
      from pg_namespace n join declared d using (nspname),
           aclexplode(coalesce(n.nspacl, acldefault('n'::"char", n.nspowner))) a
    union all
    select n.nspname || '.' || c.relname, c.relowner, a.grantee, a.privilege_type, a.is_grantable
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join declared d using (nspname),
           aclexplode(coalesce(c.relacl, acldefault((case c.relkind when 'S' then 's' else 'r' end)::"char", c.relowner))) a
     where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    union all
    select n.nspname || '.' || c.relname || '.' || t.attname, c.relowner, a.grantee, a.privilege_type, a.is_grantable
      from pg_attribute t join pg_class c on c.oid = t.attrelid
      join pg_namespace n on n.oid = c.relnamespace join declared d using (nspname),
           aclexplode(t.attacl) a
     where t.attacl is not null and not t.attisdropped
    union all
    select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           p.proowner, a.grantee, a.privilege_type, a.is_grantable
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace join declared d using (nspname),
           aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
  )
  select object, ${roleName('grantee')} as role, lower(privilege_type) as privilege, is_grantable as grantable
    from acl where grantee <> owner`;

// Default privileges that would reach new objects of a declared schema: per schema or global.
const DEFAULT_ACL = `
  select coalesce(n.nspname, '<every schema>') as schema, ${roleName('a.grantee')} as role,
         case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
           when 'T' then 'types' else 'schemas' end as kind,
         lower(a.privilege_type) as privilege
    from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
   where (d.defaclnamespace = 0 or n.nspname = any($1)) and a.grantee <> d.defaclrole`;

const TABLES_WITHOUT_RLS = `
  select n.nspname as schema, n.nspname || '.' || c.relname as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p') and n.nspname = any($1) and not c.relrowsecurity
     and (has_table_privilege('mezq_app', c.oid, 'select, insert, update, delete')
          -- Column privileges alone reach the rows too (DELETE has no column form).
          or has_any_column_privilege('mezq_app', c.oid, 'select, insert, update')
          or exists (select from pg_attribute t
                      where t.attrelid = c.oid and t.attname = 'organization_id' and not t.attisdropped))`;

// Views read their tables as their owner, the migrator, whom row level security does not stop, unless
// they are security_invoker; a materialized view keeps the rows it read that way.
const VIEWS_WITHOUT_RLS = `
  select n.nspname as schema, n.nspname || '.' || c.relname as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = any($1)
     and (c.relkind = 'm' or (c.relkind = 'v' and not coalesce(
           (select o.option_value::boolean from pg_options_to_table(c.reloptions) o where o.option_name = 'security_invoker'), false)))
     and exists (select from pg_roles r
                  where r.rolname like 'mezq%'
                    and (has_any_column_privilege(r.oid, c.oid, 'select, insert, update') or has_table_privilege(r.oid, c.oid, 'delete')))`;

const POLICIES = `
  select n.nspname as schema, n.nspname || '.' || c.relname as table, p.polname as name,
         case p.polcmd when 'r' then 'select' when 'a' then 'insert' when 'w' then 'update' when 'd' then 'delete'
           else 'all' end as command,
         array(select ${roleName('r')} from unnest(p.polroles) r order by 1) as roles,
         p.polpermissive as permissive,
         pg_get_expr(p.polqual, p.polrelid) as using, pg_get_expr(p.polwithcheck, p.polrelid) as check
    from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = any($1)`;

// Objects of the declared schemas, the schemas included, owned by anyone but the migrator.
const FOREIGN_OWNERS = `
  select nspname as name, nspowner::regrole::text as owner from pg_namespace
   where nspname = any($1) and nspowner <> $2::regrole
  union all
  select n.nspname || '.' || c.relname, c.relowner::regrole::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = any($1) and c.relowner <> $2::regrole
  union all
  select n.nspname || '.' || p.proname, p.proowner::regrole::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = any($1) and p.proowner <> $2::regrole
  union all
  select n.nspname || '.' || t.typname, t.typowner::regrole::text from pg_type t join pg_namespace n on n.oid = t.typnamespace
   where n.nspname = any($1) and t.typowner <> $2::regrole`;

const SCHEMAS = `
  select nspname as name from pg_namespace
   where nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and nspname !~ '^pg_(toast_)?temp_'`;

// Objects the migrator owns outside the declared schemas.
const MIGRATOR_OBJECTS = `
  select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relowner = $2::regrole and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S', 'c')
     and not (n.nspname = any($1)) and n.nspname <> 'supabase_migrations'
  union all
  select n.nspname || '.' || p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.proowner = $2::regrole and not (n.nspname = any($1))
  union all
  select n.nspname || '.' || t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace
   where t.typowner = $2::regrole and t.typtype in ('e', 'd', 'r', 'm') and not (n.nspname = any($1))`;

const TRIGGERS = `
  select tn.nspname as table_schema, tn.nspname || '.' || c.relname as table_name,
         fn.nspname || '.' || p.proname as function_name
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace tn on tn.oid = c.relnamespace
    join pg_proc p on p.oid = t.tgfoid join pg_namespace fn on fn.oid = p.pronamespace
   where not t.tgisinternal and tn.nspname <> fn.nspname and (tn.nspname = any($1) or fn.nspname = any($1))`;

// What Mezq's roles hold, granted by name, on the platform schemas and on their tables, columns and
// functions. owners.json cannot declare these (they are no owner's), so each one is a ratchet entry.
const PLATFORM_ACL = `
  with platform as (select unnest($1::text[]) as nspname),
  acl as (
    select 'schema ' || n.nspname as object, a.grantee, a.privilege_type, a.is_grantable
      from pg_namespace n join platform p using (nspname), aclexplode(n.nspacl) a
    union all
    select n.nspname || '.' || c.relname, a.grantee, a.privilege_type, a.is_grantable
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join platform p using (nspname), aclexplode(c.relacl) a
    union all
    select n.nspname || '.' || c.relname || '.' || t.attname, a.grantee, a.privilege_type, a.is_grantable
      from pg_attribute t join pg_class c on c.oid = t.attrelid join pg_namespace n on n.oid = c.relnamespace
      join platform p using (nspname), aclexplode(t.attacl) a
     where not t.attisdropped
    union all
    select n.nspname || '.' || p2.proname || '(' || pg_get_function_identity_arguments(p2.oid) || ')', a.grantee, a.privilege_type, a.is_grantable
      from pg_proc p2 join pg_namespace n on n.oid = p2.pronamespace join platform p using (nspname), aclexplode(p2.proacl) a
  )
  select r.rolname as role, object, lower(privilege_type) as privilege, is_grantable as grantable
    from acl join pg_roles r on r.oid = acl.grantee where r.rolname like 'mezq%'`;

// Extensions in Supabase's extensions schema: USAGE there reaches whatever they let PUBLIC run.
const EXTENSIONS = `
  select extname as name from pg_extension where extnamespace = 'extensions'::regnamespace`;

const SECURITY_DEFINER = `
  select n.nspname as schema, n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.prosecdef and n.nspname = any($1)`;

/** `role|object privilege` for every grant the owners declare. */
function declaredGrants(map: OwnerMap): Set<string> {
  const out = new Set<string>();
  for (const owner of Object.values(map.owners)) {
    for (const [role, objects] of Object.entries(owner.grants ?? {})) {
      for (const [object, privileges] of Object.entries(objects)) {
        for (const p of privileges) out.add(`${role}|${object} ${p}`);
      }
    }
  }
  return out;
}

/** `<schema>.<table> <policy>` → declaration, for every policy the owners declare. */
function declaredPolicies(map: OwnerMap): Map<string, PolicyDeclaration> {
  const out = new Map<string, PolicyDeclaration>();
  for (const owner of Object.values(map.owners)) {
    for (const [table, policies] of Object.entries(owner.policies ?? {})) {
      for (const [name, policy] of Object.entries(policies)) out.set(`${table} ${name}`, policy);
    }
  }
  return out;
}

/** The fields a policy is compared on, in a fixed order: roles sorted, predicates verbatim. */
const policyShape = (p: PolicyDeclaration) =>
  JSON.stringify([p.command, [...p.roles].sort(), p.permissive, p.using, p.check]);

/**
 * Checks the database `db` is connected to, as the migrator, against the owner map: grants and
 * policies match the declared ones exactly, no grant can be handed on, no default privilege reaches
 * anyone, tenant tables have row level security and no view gets round it, the migrator owns every object of the declared
 * schemas, every schema, object and `mezq_*` role belongs to an owner, Mezq's roles hold
 * nothing on the platform schemas beyond the ratchet's exceptions (and nothing they could hand
 * on), and the extensions schema holds only the extensions owners.json lists.
 */
export async function checkLiveDatabase(db: Queryable, map: OwnerMap): Promise<Violation[]> {
  const owners = schemaOwners(map);
  const declared = [...owners.keys()];
  const ownerOf = (schema: string) => owners.get(schema) ?? '-';
  const out: Violation[] = [];

  const expected = declaredGrants(map);
  const actual = new Set<string>();
  const acl = await db.query<{ object: string; role: string; privilege: string; grantable: boolean }>(ACL, [declared]);
  for (const r of acl.rows) {
    const key = `${r.role}|${r.object} ${r.privilege}`;
    actual.add(key);
    if (!expected.has(key)) out.push({ rule: 'live-undeclared-grant', from: r.role, to: `${r.object} ${r.privilege}` });
    // WITH GRANT OPTION would let the role hand the privilege on, outside every migration.
    if (r.grantable) out.push({ rule: 'live-grantable-privilege', from: r.role, to: `${r.object} ${r.privilege}` });
  }
  for (const key of expected) {
    if (actual.has(key)) continue;
    const [role, grant] = key.split('|') as [string, string];
    out.push({ rule: 'live-missing-grant', from: role, to: grant });
  }
  const defaults = await db.query<{ schema: string; role: string; kind: string; privilege: string }>(DEFAULT_ACL, [declared]);
  for (const r of defaults.rows) {
    out.push({ rule: 'live-default-privilege', from: r.role, to: `${r.schema} ${r.kind} ${r.privilege}` });
  }
  for (const r of (await db.query<{ schema: string; name: string }>(TABLES_WITHOUT_RLS, [declared])).rows) {
    out.push({ rule: 'live-table-without-rls', from: ownerOf(r.schema), to: r.name });
  }
  for (const r of (await db.query<{ schema: string; name: string }>(VIEWS_WITHOUT_RLS, [declared])).rows) {
    out.push({ rule: 'live-view-without-rls', from: ownerOf(r.schema), to: r.name });
  }
  const policies = declaredPolicies(map);
  const present = new Set<string>();
  for (const p of (await db.query<PolicyDeclaration & { schema: string; table: string; name: string }>(POLICIES, [declared])).rows) {
    const key = `${p.table} ${p.name}`;
    present.add(key);
    const expectedPolicy = policies.get(key);
    if (!expectedPolicy) out.push({ rule: 'live-undeclared-policy', from: ownerOf(p.schema), to: key });
    else if (policyShape(p) !== policyShape(expectedPolicy)) out.push({ rule: 'live-policy-mismatch', from: ownerOf(p.schema), to: key });
  }
  for (const key of policies.keys()) {
    if (!present.has(key)) out.push({ rule: 'live-missing-policy', from: ownerOf(key.split('.')[0] as string), to: key });
  }
  for (const r of (await db.query<{ name: string; owner: string }>(FOREIGN_OWNERS, [declared, map.migrator])).rows) {
    out.push({ rule: 'live-foreign-owner', from: r.owner, to: r.name });
  }
  for (const { name } of (await db.query<{ name: string }>(SCHEMAS)).rows) {
    if (!owners.has(name) && !PLATFORM_SCHEMAS.has(name)) out.push({ rule: 'live-unowned-schema', from: '-', to: name });
  }
  for (const { name } of (await db.query<{ name: string }>(MIGRATOR_OBJECTS, [declared, map.migrator])).rows) {
    out.push({ rule: 'live-unowned-object', from: '-', to: name });
  }
  const roles = new Set(Object.values(map.owners).flatMap((o) => o.roles ?? []));
  for (const { name } of (await db.query<{ name: string }>("select rolname as name from pg_roles where rolname like 'mezq%'")).rows) {
    if (!roles.has(name)) out.push({ rule: 'live-unowned-role', from: '-', to: name });
  }
  const triggers = await db.query<{ table_schema: string; table_name: string; function_name: string }>(TRIGGERS, [declared]);
  for (const r of triggers.rows) {
    out.push({ rule: 'live-foreign-trigger', from: ownerOf(r.table_schema), to: `${r.table_name} -> ${r.function_name}` });
  }
  for (const r of (await db.query<{ role: string; object: string; privilege: string; grantable: boolean }>(PLATFORM_ACL, [[...PLATFORM_SCHEMAS]])).rows) {
    out.push({ rule: 'live-platform-grant', from: r.role, to: `${r.object} ${r.privilege}` });
    if (r.grantable) out.push({ rule: 'live-grantable-privilege', from: r.role, to: `${r.object} ${r.privilege}` });
  }
  const allowed = new Set(map.extensions ?? []);
  for (const { name } of (await db.query<{ name: string }>(EXTENSIONS)).rows) {
    if (!allowed.has(name)) out.push({ rule: 'live-unlisted-extension', from: '-', to: name });
  }
  for (const r of (await db.query<{ schema: string; name: string }>(SECURITY_DEFINER, [declared])).rows) {
    out.push({ rule: 'live-security-definer', from: ownerOf(r.schema), to: r.name });
  }
  return out;
}

/** Live violations the ratchet does not list, and live ratchet entries that no longer happen. */
export function compareLive(violations: Violation[], ratchet: RatchetEntry[]) {
  const live = ratchet.filter((e) => isLiveRule(e.rule));
  const listed = new Set(live.map(keyOf));
  const found = new Set(violations.map(keyOf));
  return {
    unexpected: violations.filter((v) => !listed.has(keyOf(v))),
    stale: live.filter((e) => !found.has(keyOf(e))),
  };
}
