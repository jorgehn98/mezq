import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { MIGRATION_NAME } from './migrations.ts';
import { normalizeSql, ownersOf, type OwnerMap, type Violation } from './map.ts';
import type { FileFacts } from './scan.ts';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The map itself: every application file has exactly one owner, every schema and role has exactly
 * one owner, and every path, schema, role and allowlisted owner in the map matches something that
 * exists, so a rename or deletion that empties a rule fails instead of silently switching it off.
 * A schema or role is live only if real SQL creates it: commented-out SQL does not count.
 */
export function checkMeta(
  root: string,
  map: OwnerMap,
  sources: string[],
  migrations: string[],
  facts: FileFacts[],
): Violation[] {
  const out: Violation[] = [];
  for (const file of sources) {
    const owners = ownersOf(map, file);
    if (owners.length === 0) out.push({ rule: 'unowned-file', from: file, to: '-' });
    if (owners.length > 1) out.push({ rule: 'multiple-owners', from: file, to: owners.join(',') });
  }
  for (const file of migrations.filter((f) => !f.endsWith('.sql'))) {
    out.push({ rule: 'unowned-file', from: file, to: '-' });
  }
  for (const [key, path] of [
    ['generatedTypes', map.generatedTypes],
    ['tenantScope', map.tenantScope],
  ] as const) {
    if (!existsSync(join(root, path))) out.push({ rule: 'dead-path', from: key, to: path });
  }

  for (const kind of ['schemas', 'roles'] as const) {
    const claimed = new Map<string, string[]>();
    for (const [name, owner] of Object.entries(map.owners)) {
      for (const item of owner[kind] ?? []) claimed.set(item, [...(claimed.get(item) ?? []), name]);
    }
    for (const [item, owners] of claimed) {
      if (owners.length > 1) out.push({ rule: 'duplicate-owner', from: item, to: owners.sort().join(',') });
    }
  }

  const literalsOf = new Map(facts.map((f) => [f.file, f.literals.join('\n')]));
  for (const [name, owner] of Object.entries(map.owners)) {
    for (const path of owner.paths) {
      if (!existsSync(join(root, path))) out.push({ rule: 'dead-path', from: name, to: path });
    }
    for (const other of owner.imports ?? []) {
      if (!map.owners[other]) out.push({ rule: 'unknown-owner-ref', from: name, to: other });
    }
    // Where this owner can create its schemas and roles: its migrations and the SQL in its code,
    // read without comments (code comments are not literals; SQL comments are stripped).
    const text = [
      ...migrations
        .filter((f) => f.endsWith('.sql') && MIGRATION_NAME.exec(basename(f))?.[1] === name)
        .map((f) => readFileSync(join(root, f), 'utf8')),
      ...sources.filter((f) => ownersOf(map, f).includes(name)).map((f) => literalsOf.get(f) ?? ''),
    ]
      .map(normalizeSql)
      .join('\n');
    for (const schema of owner.schemas ?? []) {
      const created = new RegExp(`\\bcreate\\s+schema\\s+(?:if\\s+not\\s+exists\\s+)?${escape(schema)}\\b`);
      if (!created.test(text)) out.push({ rule: 'dead-schema', from: name, to: schema });
    }
    for (const role of owner.roles ?? []) {
      const created = new RegExp(`\\bcreate\\s+role\\s+${escape(role)}\\b`);
      if (!created.test(text)) out.push({ rule: 'dead-role', from: name, to: role });
    }
  }
  return out;
}