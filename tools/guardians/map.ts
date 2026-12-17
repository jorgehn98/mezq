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

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadOwnerMap(root: string): OwnerMap {
  const map = readJson(join(root, 'owners.json')) as OwnerMap;
  if (typeof map.generatedTypes !== 'string') throw new Error('owners.json: generatedTypes is required');
  if (typeof map.tenantScope !== 'string') throw new Error('owners.json: tenantScope is required');
  for (const [name, owner] of Object.entries(map.owners)) {
    const where = `owners.json: ${name}`;
    if (!['platform', 'core', 'composition'].includes(owner.kind)) throw new Error(`${where}: unknown kind`);
    const isCore = owner.kind === 'core';
    if (isCore !== Number.isInteger(owner.level)) throw new Error(`${where}: level is required for cores only`);
    if (isCore && (owner.level ?? 0) < 1) throw new Error(`${where}: core levels start at 1`);
    if (!Array.isArray(owner.paths) || owner.paths.length === 0) throw new Error(`${where}: paths is required`);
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
 * rules scan, so that a name inside a string or a comment never counts as a reference.
 */
export function normalizeSql(text: string): string {
  return text
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"([^"]+)"/g, '$1')
    .toLowerCase();
}
