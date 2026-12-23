import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type OwnerKind = 'platform' | 'core' | 'composition';

export interface Owner {
  kind: OwnerKind;
  /** Cores only: a core may depend on platform owners and on cores of a lower level. */
  level?: number;
  description?: string;
  /** Repo-relative files or folders. */
  paths: string[];
  /** Postgres schemas the owner alone creates, alters and queries. */
  schemas?: string[];
  /** Database roles the owner alone creates and alters. */
  roles?: string[];
  /** When present, the only owners this one may import, on top of the level rules. */
  imports?: string[];
  /**
   * Every privilege a declared role holds on this owner's schemas: role → object → privileges.
   * Objects are `schema <name>`, `<schema>.<table>`, `<schema>.<table>.<column>` or
   * `<schema>.<function>(<argument types>)`. The live guardian compares them exactly with the database.
   */
  grants?: Record<string, Record<string, string[]>>;
  /**
   * Every row level security policy on this owner's tables: `<schema>.<table>` → policy name →
   * definition. `using` and `check` are the predicates exactly as `pg_get_expr` prints them (copy
   * them from the database, never reformat), or null. The live guardian compares them exactly.
   */
  policies?: Record<string, Record<string, PolicyDeclaration>>;
}

export interface PolicyDeclaration {
  command: 'select' | 'insert' | 'update' | 'delete' | 'all';
  roles: string[];
  permissive: boolean;
  using: string | null;
  check: string | null;
}

export interface OwnerMap {
  /** Folder of the generated per-schema Kysely types: `<folder>/<schema>.ts`. */
  generatedTypes: string;
  /**
   * The only module (with its own tests) allowed to name the tenant context (`set_config`,
   * `SET [SESSION|LOCAL] app.`, `app.org_id`, `app.user_id`): through the transaction pooler a session-level value
   * reaches other clients, so tenant scope is set in one place.
   */
  tenantScope: string;
  /** The role that runs the migrations and owns every object of the declared schemas. */
  migrator: string;
  /**
   * Every extension allowed in Supabase's extensions schema: mezq_app holds USAGE there (decision
   * 0014), which reaches whatever these extensions let PUBLIC run.
   */
  extensions?: string[];
  /**
   * Folders of test tooling besides the conventions (a `testing` folder, a `testing.ts` or
   * `*-testing.ts` module, a `*.test.ts` file): what the image leaves out (.dockerignore) and code it ships never imports.
   */
  testOnly?: string[];
  owners: Record<string, Owner>;
}

/** One boundary crossing. `from` and `to` identify it in the ratchet. */
export interface Violation {
  rule: string;
  from: string;
  to: string;
}

export interface RatchetEntry extends Violation {
  reason: string;
  status: 'permanent' | 'retire';
  /** Required for `retire`: the task that removes the exception. */
  task?: string;
}

/** What a role may be granted on a declared schema; TRUNCATE skips row triggers, and the rest is DDL. */
const GRANTABLE = new Set(['select', 'insert', 'update', 'delete', 'usage', 'execute']);
const COMMANDS = new Set(['select', 'insert', 'update', 'delete', 'all']);

function validPolicy(p: PolicyDeclaration, roles: Set<string>): boolean {
  const predicate = (q: unknown) => q === null || (typeof q === 'string' && q !== '');
  return (
    COMMANDS.has(p.command) &&
    Array.isArray(p.roles) &&
    p.roles.length > 0 &&
    p.roles.every((r) => roles.has(r)) &&
    typeof p.permissive === 'boolean' &&
    predicate(p.using) &&
    predicate(p.check)
  );
}

/** The schema a grants key names: `schema x`, `x.table`, `x.table.column` or `x.fn(...)`. */
export const schemaOfObject = (object: string) =>
  object.startsWith('schema ') ? object.slice('schema '.length) : (object.split('.')[0] as string);

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadOwnerMap(root: string): OwnerMap {
  const map = readJson(join(root, 'owners.json')) as OwnerMap;
  if (typeof map.generatedTypes !== 'string') throw new Error('owners.json: generatedTypes is required');
  if (typeof map.tenantScope !== 'string') throw new Error('owners.json: tenantScope is required');
  if (typeof map.migrator !== 'string') throw new Error('owners.json: migrator is required');
  const roles = new Set(Object.values(map.owners).flatMap((o) => o.roles ?? []));
  for (const [name, owner] of Object.entries(map.owners)) {
    const where = `owners.json: ${name}`;
    if (!['platform', 'core', 'composition'].includes(owner.kind)) throw new Error(`${where}: unknown kind`);
    const isCore = owner.kind === 'core';
    if (isCore !== Number.isInteger(owner.level)) throw new Error(`${where}: level is required for cores only`);
    if (isCore && (owner.level ?? 0) < 1) throw new Error(`${where}: core levels start at 1`);
    if (!Array.isArray(owner.paths) || owner.paths.length === 0) throw new Error(`${where}: paths is required`);
    for (const [role, objects] of Object.entries(owner.grants ?? {})) {
      if (!roles.has(role)) throw new Error(`${where}: grants to ${role}, which no owner declares`);
      for (const [object, privileges] of Object.entries(objects)) {
        if (!(owner.schemas ?? []).includes(schemaOfObject(object))) {
          throw new Error(`${where}: grants on ${object} outside its schemas`);
        }
        for (const p of privileges) if (!GRANTABLE.has(p)) throw new Error(`${where}: ${p} on ${object} is not grantable`);
      }
    }
    for (const [table, policies] of Object.entries(owner.policies ?? {})) {
      if (!(owner.schemas ?? []).includes(schemaOfObject(table))) {
        throw new Error(`${where}: policies on ${table} outside its schemas`);
      }
      for (const [name, policy] of Object.entries(policies)) {
        if (!validPolicy(policy, roles)) throw new Error(`${where}: policy ${name} on ${table} is invalid`);
      }
    }
  }
  return map;
}

export function loadRatchet(root: string): RatchetEntry[] {
  const { entries } = readJson(join(root, 'ratchet.json')) as { entries: RatchetEntry[] };
  for (const e of entries) {
    const valid =
      typeof e.rule === 'string' &&
      typeof e.from === 'string' &&
      typeof e.to === 'string' &&
      typeof e.reason === 'string' &&
      e.reason.trim() !== '' &&
      (e.status === 'permanent' || (e.status === 'retire' && typeof e.task === 'string' && e.task !== ''));
    if (!valid) throw new Error(`ratchet.json: invalid entry ${JSON.stringify(e)}`);
  }
  return entries;
}

export const keyOf = (v: Violation) => `${v.rule}|${v.from}|${v.to}`;

/** Owners whose paths contain the repo-relative `file`. */
export function ownersOf(map: OwnerMap, file: string): string[] {
  return Object.entries(map.owners)
    .filter(([, o]) => o.paths.some((p) => file === p || file.startsWith(`${p}/`)))
    .map(([name]) => name);
}

/** Schema name → owner, for every schema declared in the map. */
export function schemaOwners(map: OwnerMap): Map<string, string> {
  return new Map(Object.entries(map.owners).flatMap(([name, o]) => (o.schemas ?? []).map((s) => [s, name])));
}

/**
 * Comments and single-quoted strings removed, lowercase, quoted identifiers unquoted: what the SQL
 * rules scan, so that a name inside a string or a comment never counts as a reference. One pass from
 * left to right, so a comment marker inside a string is text and a quote inside a comment opens nothing.
 */
export function normalizeSql(text: string): string {
  return text
    .replace(/'(?:[^']|'')*'|"[^"]+"|--[^\n]*|\/\*[\s\S]*?\*\//g, (token) =>
      token.startsWith("'") ? "''" : token.startsWith('"') ? token.slice(1, -1) : ' ',
    )
    .toLowerCase();
}
