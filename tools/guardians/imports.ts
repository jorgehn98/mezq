import { ownersOf, type OwnerMap, type Violation } from './map.ts';
import type { FileFacts } from './scan.ts';

/** Which rule, if any, an import from owner `fromName` into owner `toName` breaks. */
function importRule(map: OwnerMap, fromName: string, toName: string): string | undefined {
  const from = map.owners[fromName];
  const to = map.owners[toName];
  if (!from || !to) return undefined;
  if (from.imports && !from.imports.includes(toName)) return 'imports-not-allowed';
  if (to.kind === 'composition') return 'imports-composition';
  if (from.kind === 'platform') return to.kind === 'platform' ? undefined : 'platform-imports-above';
  if (from.kind === 'core' && to.kind === 'core') {
    if ((to.level ?? 0) > (from.level ?? 0)) return 'imports-upper';
    if (to.level === from.level) return 'imports-sibling';
  }
  return undefined;
}

/** Where the image takes code from (Dockerfile): only these folders ship. */
const SHIPPED_ROOTS = ['apps/server/src/', 'packages/contracts/src/', 'apps/web/src/'];

/** Test support: a `testing` folder, a `testing.ts` or `*-testing.ts` module, a test file, or a folder the map declares test-only. */
export function isTestSupport(map: OwnerMap, file: string): boolean {
  return /(^|\/)([\w.-]*-)?testing(\/|\.tsx?$)/.test(file) || /\.test\.tsx?$/.test(file) || (map.testOnly ?? []).some((p) => file === p || file.startsWith(`${p}/`));
}

/** Code the image ships: under its roots and not test support. */
const ships = (map: OwnerMap, file: string) => SHIPPED_ROOTS.some((r) => file.startsWith(r)) && !isTestSupport(map, file);

function reaches(edges: Map<string, Set<string>>, start: string, goal: string): boolean {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const node = stack.pop() as string;
    if (node === goal) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    stack.push(...(edges.get(node) ?? []));
  }
  return false;
}

/**
 * Imports between owners: nothing imports the composition layer, an upper core or a sibling;
 * platform code imports only platform code; an allowlist narrows an owner further; and no two
 * owners depend on each other, directly or through others. Code the image ships never imports test
 * support, which the image leaves out: an accidental import would only fail in production.
 */
export function checkImports(map: OwnerMap, facts: FileFacts[]): Violation[] {
  const out: Violation[] = [];
  const edges = new Map<string, Set<string>>();
  for (const f of facts) {
    const fromOwners = ownersOf(map, f.file);
    const fromName = fromOwners[0];
    if (fromName === undefined || fromOwners.length > 1) continue; // the meta rules report it
    // A module name built at runtime cannot be checked, so it has to be listed in the ratchet.
    if (f.dynamicImports > 0) out.push({ rule: 'dynamic-import', from: f.file, to: '<dynamic>' });
    // An internal import that resolves to nothing could hide a crossing, so it fails on its own.
    for (const specifier of f.unresolved) out.push({ rule: 'unresolved-import', from: f.file, to: specifier });
    const shipped = ships(map, f.file);
    for (const imp of f.imports) {
      if (imp.external || imp.target === undefined) continue;
      if (shipped && isTestSupport(map, imp.target)) out.push({ rule: 'imports-test-support', from: f.file, to: imp.target });
      const toOwners = ownersOf(map, imp.target);
      const toName = toOwners[0];
      if (toName === undefined) {
        out.push({ rule: 'imports-unowned', from: f.file, to: imp.target });
        continue;
      }
      if (toOwners.length > 1 || toName === fromName) continue;
      const targets = edges.get(fromName) ?? new Set<string>();
      edges.set(fromName, targets.add(toName));
      const rule = importRule(map, fromName, toName);
      if (rule) out.push({ rule, from: f.file, to: imp.target });
    }
  }
  for (const [from, targets] of edges) {
    for (const to of targets) if (reaches(edges, to, from)) out.push({ rule: 'owner-cycle', from, to });
  }
  return out;
}