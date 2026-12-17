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
 * owners depend on each other, directly or through others.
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
    for (const imp of f.imports) {
      if (imp.external || imp.target === undefined) continue;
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