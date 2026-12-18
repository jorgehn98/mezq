import { checkDataAccess } from './data-access.ts';
import { checkImports } from './imports.ts';
import { isLiveRule } from './live.ts';
import { keyOf, loadOwnerMap, loadRatchet, type RatchetEntry, type Violation } from './map.ts';
import { checkMeta } from './meta.ts';
import { checkMigrations } from './migrations.ts';
import { listFiles, scanFiles, sourceFiles } from './scan.ts';

/** Every rule the guardians report. The test suite requires a fixture that fires each one. */
export const RULES = [
  'imports-upper',
  'imports-sibling',
  'imports-composition',
  'platform-imports-above',
  'imports-not-allowed',
  'imports-unowned',
  'imports-test-support',
  'owner-cycle',
  'dynamic-import',
  'unresolved-import',
  'foreign-schema-sql',
  'foreign-schema-types',
  'foreign-schema-client',
  'dynamic-schema',
  'tenant-context-outside-scope',
  'migration-name',
  'migration-unknown-owner',
  'migration-foreign-object',
  'migration-unqualified',
  'migration-foreign-reference',
  'migration-client-grant',
  'migration-foreign-role',
  'unowned-file',
  'multiple-owners',
  'dead-path',
  'dead-schema',
  'dead-role',
  'duplicate-owner',
  'unknown-owner-ref',
] as const;

export interface Report {
  violations: Violation[];
  /** Violations the ratchet does not list: new boundary crossings. */
  unexpected: Violation[];
  /** Ratchet entries that no longer happen: remove them so the list only shrinks. */
  stale: RatchetEntry[];
}

/** Runs every guardian over the repository at `root` and compares the result with its ratchet. */
export function runGuardians(root: string): Report {
  const map = loadOwnerMap(root);
  const ratchet = loadRatchet(root);
  const sources = sourceFiles(root);
  const migrations = listFiles(root, 'supabase/migrations');
  const facts = scanFiles(root, sources);

  const unique = new Map<string, Violation>();
  for (const v of [
    ...checkMeta(root, map, sources, migrations, facts),
    ...checkImports(map, facts),
    ...checkDataAccess(map, facts),
    ...checkMigrations(root, map, migrations),
  ]) {
    unique.set(keyOf(v), v);
  }
  const violations = [...unique.values()];
  const listed = new Set(ratchet.map(keyOf));
  return {
    violations,
    unexpected: violations.filter((v) => !listed.has(keyOf(v))),
    // Live rules run against a database in the DB suite (live.ts), which reports their stale entries.
    stale: ratchet.filter((e) => !isLiveRule(e.rule) && !unique.has(keyOf(e))),
  };
}