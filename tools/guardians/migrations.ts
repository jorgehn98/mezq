import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { normalizeSql, schemaOwners, type OwnerMap, type Violation } from './map.ts';

/** `<14-digit timestamp>_<owner>__<description>.sql` */
export const MIGRATION_NAME = /^\d{14}_([a-z][a-z0-9]*)__[a-z0-9_]+\.sql$/;

const NAME = '[a-z_][a-z0-9_]*(?:\\.[a-z_][a-z0-9_]*)?';
const SCHEMA_DDL = /\b(?:create|alter|drop)\s+schema\s+(?:if\s+(?:not\s+)?exists\s+)?([a-z_][a-z0-9_]*)/g;
const OBJECT_DDL = new RegExp(
  `\\b(create(?:\\s+or\\s+replace)?|alter|drop|comment\\s+on)\\s+(?:(?:temp|temporary|unlogged|materialized|unique)\\s+)*` +
    `(table|view|function|procedure|routine|type|sequence|domain|aggregate|index)\\s+(?:concurrently\\s+)?` +
    `(?:if\\s+(?:not\\s+)?exists\\s+)?(?:only\\s+)?(${NAME})`,
  'g',
);
const ATTACHED_DDL = new RegExp(
  `\\b(?:create|alter|drop)\\s+(?:unique\\s+)?(?:index|trigger|policy|rule)\\b[^;]*?\\bon\\s+(?:only\\s+)?(${NAME})`,
  'g',
);
const GRANT = /\b(grant|revoke)\s+([^;]*?)\s+on\s+([^;]*?)\s+(?:to|from)\s+([^;]*)/g;
/** `grant <role>[, …] to <role>[, …]`: a role membership grant (it has no `on`). */
const MEMBERSHIP = /\bgrant\s+([^;]*?)\s+to\s+([^;]*)/g;
const SET_SCHEMA =
  /\balter\s+(?:table|view|materialized\s+view|function|procedure|routine|type|sequence|domain|aggregate)\b[^;]*?\bset\s+schema\s+([a-z_][a-z0-9_]*)/g;
/** The options of `create role <name> …`, where `in role`, `role` and `admin` grant memberships. */
const CREATE_ROLE_OPTIONS = /\bcreate\s+role\s+(?:if\s+not\s+exists\s+)?[a-z_][a-z0-9_]*([^;]*)/g;
const ROLE_LIST = '([a-z_][a-z0-9_]*(?:\\s*,\\s*[a-z_][a-z0-9_]*)*)';
const IN_ROLE = new RegExp(`\\bin\\s+(?:role|group)\\s+${ROLE_LIST}`, 'g');
const MEMBER_ROLES = new RegExp(`\\b(?:role|admin|user)\\s+${ROLE_LIST}`, 'g');
const DEFAULT_PRIVILEGES = /\balter\s+default\s+privileges\b([^;]*)/g;
const ROLE_DDL = /\b(?:create|alter|drop)\s+role\s+(?:if\s+(?:not\s+)?exists\s+)?([a-z_][a-z0-9_]*)/g;
const REFERENCE = /\b([a-z_][a-z0-9_]*)\s*\.\s*([a-z_][a-z0-9_]*)/g;
const CLIENT_ROLES = /\b(?:anon|authenticated|public)\b/;
const CLIENT_ROLE = /^(?:anon|authenticated|public)$/;

const list = (text: string) =>
  text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Each migration belongs to the owner its name declares and touches only that owner's schemas and
 * roles: it never creates, alters, drops or grants on another schema's objects, never references
 * another owner's schema, never moves an object into another schema, grants only memberships between
 * its own roles, and never grants anything (not even `usage` or `select`, nor a role) to the roles
 * clients use directly (`anon`, `authenticated`, `public`): the Data API exposes no Mezq schema.
 * Object names must be schema-qualified. This is a lexical
 * check over comment- and string-free SQL, not a parser: SQL built at runtime (`execute format`)
 * escapes it and is covered by the database tests.
 */
export function checkMigrations(root: string, map: OwnerMap, files: string[]): Violation[] {
  const out: Violation[] = [];
  const declared = schemaOwners(map);
  for (const file of files.filter((f) => f.endsWith('.sql'))) {
    const report = (rule: string, to: string) => out.push({ rule, from: file, to });
    const ownerName = MIGRATION_NAME.exec(basename(file))?.[1];
    if (ownerName === undefined) {
      report('migration-name', basename(file));
      continue;
    }
    const owner = map.owners[ownerName];
    if (!owner || (!owner.schemas?.length && !owner.roles?.length)) {
      report('migration-unknown-owner', ownerName);
      continue;
    }
    const own = new Set(owner.schemas);
    const roles = new Set(owner.roles);
    const foreign = new Set<string>();
    const target = (name: string) => {
      const [schema, object] = name.split('.');
      if (object === undefined) report('migration-unqualified', name);
      else if (!own.has(schema as string)) {
        foreign.add(name);
        report('migration-foreign-object', name);
      }
    };
    const schemaTarget = (schema: string) => {
      if (!own.has(schema)) report('migration-foreign-object', schema);
    };
    const sql = normalizeSql(readFileSync(join(root, file), 'utf8'));

    for (const [, schema] of sql.matchAll(SCHEMA_DDL)) schemaTarget(schema as string);
    for (const [, verb, kind, name] of sql.matchAll(OBJECT_DDL)) {
      // `create index <name> on <table>`: the index name is unqualified by syntax; ATTACHED_DDL checks the table.
      if (kind === 'index' && verb?.startsWith('create')) continue;
      target(name as string);
    }
    for (const [, name] of sql.matchAll(ATTACHED_DDL)) target(name as string);
    for (const [, verb, , on, grantees] of sql.matchAll(GRANT)) {
      const subject = (on as string).replace(/\([^)]*\)/g, '').trim();
      const inSchema = /^all\s+(?:tables|sequences|functions|procedures|routines)\s+in\s+schema\s+(.+)$/.exec(subject);
      const typed = /^(schema|table|sequence|function|procedure|routine|type|domain)\s+(.+)$/.exec(subject);
      if (/^(?:tables|sequences|functions|routines|types|schemas)$/.test(subject)) {
        // Default privileges: DEFAULT_PRIVILEGES checks their schema.
      } else if (inSchema) list(inSchema[1] as string).forEach(schemaTarget);
      else if (typed?.[1] === 'schema') list(typed[2] as string).forEach(schemaTarget);
      else list(typed ? (typed[2] as string) : subject).forEach(target);
      if (verb === 'grant' && CLIENT_ROLES.test(grantees as string)) report('migration-client-grant', subject);
    }
    for (const [, rest] of sql.matchAll(DEFAULT_PRIVILEGES)) {
      const inSchema = /\bin\s+schema\s+([a-z0-9_,\s]+?)\s+(?:grant|revoke)\b/.exec(rest as string);
      if (inSchema) list(inSchema[1] as string).forEach(schemaTarget);
      else report('migration-foreign-object', 'default privileges');
    }
    for (const [, schema] of sql.matchAll(SET_SCHEMA)) schemaTarget(schema as string);
    for (const [, granted, grantees] of sql.matchAll(MEMBERSHIP)) {
      if (/\bon\b/.test(granted as string)) continue; // a privilege grant, checked above
      for (const role of list(granted as string)) {
        if (!roles.has(role)) report('migration-foreign-role', role);
      }
      for (const grantee of list((grantees as string).split(/\s+(?:with|granted)\b/)[0] as string)) {
        if (CLIENT_ROLE.test(grantee)) report('migration-client-grant', grantee);
        else if (!roles.has(grantee)) report('migration-foreign-role', grantee);
      }
    }
    for (const [, options] of sql.matchAll(CREATE_ROLE_OPTIONS)) {
      // `in role r`: the new role joins r, like `grant r to <new>`.
      for (const [, granted] of (options as string).matchAll(IN_ROLE)) {
        for (const role of list(granted as string)) if (!roles.has(role)) report('migration-foreign-role', role);
      }
      // `role m` / `admin m`: m joins the new role, like `grant <new> to m`.
      for (const [, members] of (options as string).replace(IN_ROLE, '').matchAll(MEMBER_ROLES)) {
        for (const member of list(members as string)) {
          if (CLIENT_ROLE.test(member)) report('migration-client-grant', member);
          else if (!roles.has(member)) report('migration-foreign-role', member);
        }
      }
    }
    for (const [, role] of sql.matchAll(ROLE_DDL)) {
      if (!roles.has(role as string)) report('migration-foreign-role', role as string);
    }
    for (const [, schema, object] of sql.matchAll(REFERENCE)) {
      const name = `${schema}.${object}`;
      if (declared.has(schema as string) && !own.has(schema as string) && !foreign.has(name)) {
        report('migration-foreign-reference', name);
      }
    }
  }
  return out;
}