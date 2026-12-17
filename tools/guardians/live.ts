import { keyOf, schemaOwners, type OwnerMap, type RatchetEntry, type Violation } from './map.ts';

/**
 * Rules checked against a live database, where SQL built at runtime (`execute format`) and anything
 * applied outside the migrations show up too. The database test suite runs them on the local stack
 * after every migration. Their exceptions share ratchet.json with the static rules.
 */
export const LIVE_RULES = [
  'live-client-privilege',
  'live-operator-privilege',
  'live-app-privilege',
  'live-default-privilege',
  'live-table-without-rls',
  'live-unowned-schema',
  'live-unowned-object',
  'live-unowned-role',
  'live-foreign-trigger',
  'live-security-definer',
] as const;

export const isLiveRule = (rule: string) => (LIVE_RULES as readonly string[]).includes(rule);

/** The roles clients use directly through Supabase's Data API, plus PUBLIC (every role). */
const CLIENT_ROLES = new Set(['public', 'anon', 'authenticated', 'service_role']);
/** What mezq_app never needs: TRUNCATE skips row triggers (and so the audit's append-only rule). */
const APP_FORBIDDEN = new Set(['TRUNCATE', 'REFERENCES', 'TRIGGER', 'CREATE']);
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

// Every ACL entry on the declared schemas and their tables, sequences, views, columns and
// functions. A null ACL means the built-in default, which for functions is EXECUTE to PUBLIC.
const ACL = `
  with declared as (select unnest($1::text[]) as nspname),
  acl as (
    select n.nspname as schema, 'schema ' || n.nspname as object, a.grantee, a.privilege_type
      from pg_namespace n join declared d using (nspname),
           aclexplode(coalesce(n.nspacl, acldefault('n'::"char", n.nspowner))) a
    union all
    select n.nspname, n.nspname || '.' || c.relname, a.grantee, a.privilege_type
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join declared d using (nspname),
           aclexplode(coalesce(c.relacl, acldefault((case c.relkind when 'S' then 's' else 'r' end)::"char", c.relowner))) a
     where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    union all
    select n.nspname, n.nspname || '.' || c.relname || '.' || t.attname, a.grantee, a.privilege_type
      from pg_attribute t join pg_class c on c.oid = t.attrelid
      join pg_namespace n on n.oid = c.relnamespace join declared d using (nspname),
           aclexplode(t.attacl) a
     where t.attacl is not null and not t.attisdropped
    union all
    select n.nspname, n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           a.grantee, a.privilege_type
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace join declared d using (nspname),
           aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
  )
  select schema, object, case when grantee = 0 then 'public' else grantee::regrole::text end as role, privilege_type
    from acl
   where grantee <> (select nspowner from pg_namespace where nspname = acl.schema)`;

// Default privileges that would reach new objects of a declared schema: per schema or global.
const DEFAULT_ACL = `
  select coalesce(n.nspname, '<every schema>') as schema,
         case when a.grantee = 0 then 'public' else a.grantee::regrole::text end as role
    from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
   where (d.defaclnamespace = 0 or n.nspname = any($1)) and a.grantee <> d.defaclrole`;

const TABLES_WITHOUT_RLS = `
  select n.nspname as schema, n.nspname || '.' || c.relname as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p') and n.nspname = any($1) and not c.relrowsecurity
     and (has_table_privilege('mezq_app', c.oid, 'select, insert, update, delete')
          or exists (select from pg_attribute t
                      where t.attrelid = c.oid and t.attname = 'organization_id' and not t.attisdropped))`;

const SCHEMAS = `
  select nspname as name from pg_namespace
   where nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and nspname !~ '^pg_(toast_)?temp_'`;

// Objects the connected role (the migrator) owns outside the declared schemas.
const MIGRATOR_OBJECTS = `
  select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relowner = current_user::regrole and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S', 'c')
     and not (n.nspname = any($1)) and n.nspname <> 'supabase_migrations'
  union all
  select n.nspname || '.' || p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.proowner = current_user::regrole and not (n.nspname = any($1))
  union all
  select n.nspname || '.' || t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace
   where t.typowner = current_user::regrole and t.typtype in ('e', 'd', 'r', 'm') and not (n.nspname = any($1))`;

const TRIGGERS = `
  select tn.nspname as table_schema, tn.nspname || '.' || c.relname as table_name,
         fn.nspname as function_schema, fn.nspname || '.' || p.proname as function_name
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace tn on tn.oid = c.relnamespace
    join pg_proc p on p.oid = t.tgfoid join pg_namespace fn on fn.oid = p.pronamespace
   where not t.tgisinternal and tn.nspname <> fn.nspname and (tn.nspname = any($1) or fn.nspname = any($1))`;

const SECURITY_DEFINER = `
  select n.nspname as schema, n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.prosecdef and n.nspname = any($1)`;

/**
 * Checks the database `db` is connected to, as the migrator role, against the owner map: who may
 * reach the declared schemas, that tenant tables have row level security, and that every schema,
 * object and `mezq_*` role belongs to an owner.
 */
export async function checkLiveDatabase(db: Queryable, map: OwnerMap): Promise<Violation[]> {
  const owners = schemaOwners(map);
  const declared = [...owners.keys()];
  const ownerOf = (schema: string) => owners.get(schema) ?? '-';
  const out: Violation[] = [];

  for (const r of (await db.query<{ schema: string; object: string; role: string; privilege_type: string }>(ACL, [declared])).rows) {
    if (CLIENT_ROLES.has(r.role)) out.push({ rule: 'live-client-privilege', from: r.role, to: r.object });
    else if (r.role === 'mezq_operator') out.push({ rule: 'live-operator-privilege', from: r.role, to: r.object });
    else if (r.role === 'mezq_app' && APP_FORBIDDEN.has(r.privilege_type)) {
      out.push({ rule: 'live-app-privilege', from: r.privilege_type.toLowerCase(), to: r.object });
    }
  }
  for (const r of (await db.query<{ schema: string; role: string }>(DEFAULT_ACL, [declared])).rows) {
    if (CLIENT_ROLES.has(r.role) || r.role === 'mezq_operator') {
      out.push({ rule: 'live-default-privilege', from: r.role, to: r.schema });
    }
  }
  for (const r of (await db.query<{ schema: string; name: string }>(TABLES_WITHOUT_RLS, [declared])).rows) {
    out.push({ rule: 'live-table-without-rls', from: ownerOf(r.schema), to: r.name });
  }
  for (const { name } of (await db.query<{ name: string }>(SCHEMAS)).rows) {
    if (!owners.has(name) && !PLATFORM_SCHEMAS.has(name)) out.push({ rule: 'live-unowned-schema', from: '-', to: name });
  }
  for (const { name } of (await db.query<{ name: string }>(MIGRATOR_OBJECTS, [declared])).rows) {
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
