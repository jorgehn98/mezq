import { basename } from 'node:path';
import { normalizeSql, ownersOf, schemaOwners, type OwnerMap, type Violation } from './map.ts';
import type { FileFacts } from './scan.ts';

const QUALIFIED = /\b([a-z_][a-z0-9_]*)\s*\.\s*[a-z_]/g;

/**
 * Data access in application code: an owner uses only its own schemas, whether through SQL text
 * (`sql` templates, `.query()` strings), the generated types it imports or the schema it binds a
 * Kysely client to. Platform owners may pass a schema name held in a variable, because the
 * mechanism that builds per-schema clients lives there; anywhere else it must be a literal.
 */
export function checkDataAccess(map: OwnerMap, facts: FileFacts[]): Violation[] {
  const out: Violation[] = [];
  // Only the tenant module and its own tests (`tenant.test.ts`, `tenant.db.test.ts`) may set or
  // read the tenant context: through the transaction pooler a session-level value reaches other clients.
  const scopeBase = map.tenantScope.replace(/\.[^./]+$/, '');
  const inTenantScope = (file: string) =>
    file === map.tenantScope || (file.startsWith(`${scopeBase}.`) && /\.test\.[cm]?[jt]sx?$/.test(file));
  for (const f of facts) {
    if (inTenantScope(f.file)) continue;
    for (const form of f.tenantContext) out.push({ rule: 'tenant-context-outside-scope', from: f.file, to: form });
  }
  const schemas = schemaOwners(map);
  const typesDir = `${map.generatedTypes.replace(/\/$/, '')}/`;
  for (const f of facts) {
    const owners = ownersOf(map, f.file);
    const owner = owners.length === 1 ? map.owners[owners[0] as string] : undefined;
    if (!owner) continue;
    const own = new Set(owner.schemas ?? []);

    for (const imp of f.imports) {
      if (!imp.target?.startsWith(typesDir)) continue;
      const schema = basename(imp.target).replace(/\.[^.]+$/, '');
      if (!own.has(schema)) out.push({ rule: 'foreign-schema-types', from: f.file, to: schema });
    }
    for (const text of f.sqlTexts) {
      for (const [, schema] of normalizeSql(text).matchAll(QUALIFIED)) {
        if (schema && schemas.has(schema) && !own.has(schema)) {
          out.push({ rule: 'foreign-schema-sql', from: f.file, to: schema });
        }
      }
    }
    for (const schema of f.schemaArgs) {
      if (schema === null) {
        if (owner.kind !== 'platform') out.push({ rule: 'dynamic-schema', from: f.file, to: '<dynamic>' });
      } else if (!own.has(schema)) {
        out.push({ rule: 'foreign-schema-client', from: f.file, to: schema });
      }
    }
  }
  return out;
}