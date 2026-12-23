import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RULES, runGuardians } from './check.ts';
import type { Owner, OwnerMap, RatchetEntry, Violation } from './map.ts';

const policy = (patch: Record<string, unknown> = {}) => ({
  command: 'select',
  roles: ['mezq_app'],
  permissive: true,
  using: "(organization_id = (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid)",
  check: null,
  ...patch,
});

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('the repository', () => {
  const report = runGuardians(repoRoot);

  it('crosses no boundary outside the ratchet', () => {
    expect(report.unexpected).toEqual([]);
  });

  it('lists no ratchet entry that no longer happens', () => {
    expect(report.stale).toEqual([]);
  });
});

// A small repository with every kind of owner and no violation. Each case adds what breaks one rule.
const baseMap = (): OwnerMap => ({
  generatedTypes: 'apps/server/src/kernel/db/types',
  migrator: 'postgres',
  tenantScope: 'apps/server/src/kernel/tenant.ts',
  owners: {
    kernel: { kind: 'platform', paths: ['apps/server/src/kernel'], schemas: ['kernel'], roles: ['mezq_app'] },
    contracts: { kind: 'platform', paths: ['packages/contracts/src'] },
    identity: { kind: 'core', level: 1, paths: ['apps/server/src/cores/identity'], schemas: ['identity'] },
    organizations: {
      kind: 'core',
      level: 1,
      paths: ['apps/server/src/cores/organizations'],
      schemas: ['organizations'],
    },
    ai: { kind: 'core', level: 2, paths: ['apps/server/src/cores/ai'], schemas: ['ai'] },
    http: { kind: 'composition', paths: ['apps/server/src/http'] },
    web: { kind: 'composition', paths: ['apps/web/src'], imports: ['contracts'] },
  },
});

const baseFiles: Record<string, string> = {
  'package.json': '{ "type": "module" }\n',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      module: 'nodenext',
      moduleResolution: 'nodenext',
      allowImportingTsExtensions: true,
      noEmit: true,
      paths: {
        '@cores/*': ['./apps/server/src/cores/*'],
        '@contracts': ['./packages/contracts/src/index.ts'],
      },
    },
  }),
  'apps/server/src/kernel/db.ts': 'export const kernel = 1;\n',
  'apps/server/src/kernel/tenant.ts':
    'declare const sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown;\n' +
    "export const scope = (org: string) => sql`select set_config('app.org_id', ${org}, true)`;\n",
  'apps/server/src/kernel/tenant.db.test.ts':
    "declare const client: { query(text: string): unknown };\nclient.query(\"select set_config('app.org_id', '', true)\");\n" +
    "client.query(\"set local app.org_id = ''\");\n",
  'apps/server/src/kernel/db/types/identity.ts': 'export interface DB { users: { id: string } }\n',
  'apps/server/src/kernel/db/types/organizations.ts': 'export interface DB { members: { id: string } }\n',
  'packages/contracts/src/index.ts': "export type Health = { status: 'ok' };\n",
  'apps/server/src/cores/identity/index.ts':
    "import { kernel } from '../../kernel/db.ts';\n" +
    "import type { DB } from '../../kernel/db/types/identity.ts';\n" +
    "export const identity = kernel;\nexport type User = DB['users'];\n" +
    "declare const sql: (s: TemplateStringsArray) => unknown;\nexport const q = sql`select id from identity.users`;\n",
  'apps/server/src/cores/organizations/index.ts':
    "import { kernel } from '../../kernel/db.ts';\nexport const organizations = kernel;\n",
  'apps/server/src/cores/ai/index.ts': "import { identity } from '@cores/identity/index.ts';\nexport const ai = identity;\n",
  'apps/server/src/http/app.ts':
    "import { ai } from '../cores/ai/index.ts';\nimport { organizations } from '../cores/organizations/index.ts';\n" +
    'export const app = [ai, organizations];\n',
  'apps/web/src/main.ts': "import type { Health } from '@contracts';\nexport const health: Health | undefined = undefined;\n",
  'supabase/migrations/20260101000000_kernel__init.sql': 'create schema kernel;\ncreate role mezq_app login;\n',
  'supabase/migrations/20260101000100_identity__init.sql':
    'create schema identity;\ncreate table identity.users (id uuid primary key);\n' +
    'grant select on identity.users to mezq_app;\n',
  'supabase/migrations/20260101000200_organizations__init.sql':
    'create schema organizations;\ncreate table organizations.members (id uuid primary key);\n',
  'supabase/migrations/20260101000300_ai__init.sql': 'create schema ai;\n',
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(
  files: Record<string, string> = {},
  patch: (map: OwnerMap) => void = () => undefined,
  ratchet: unknown[] = [],
  links: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'mezq-guardians-'));
  dirs.push(root);
  const map = baseMap();
  patch(map);
  const all = { ...baseFiles, ...files, 'owners.json': JSON.stringify(map), 'ratchet.json': JSON.stringify({ entries: ratchet }) };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }
  return root;
}

interface Case extends Violation {
  files?: Record<string, string>;
  patch?: (map: OwnerMap) => void;
  /** Symlinks, path → target, as pnpm creates for workspace packages. */
  links?: Record<string, string>;
}

const id = 'apps/server/src/cores/identity';
const mig = 'supabase/migrations';
const cases: Case[] = [
  // Imports: each case also uses a different import form, so every form is proven to be read.
  {
    rule: 'imports-upper',
    files: { [`${id}/upper.ts`]: "export { ai } from '../ai/index.ts';\n" },
    from: `${id}/upper.ts`,
    to: 'apps/server/src/cores/ai/index.ts',
  },
  {
    rule: 'imports-sibling',
    files: {
      [`${id}/sibling.ts`]:
        "import type { organizations } from '@cores/organizations/index.ts';\nexport type O = typeof organizations;\n",
    },
    from: `${id}/sibling.ts`,
    to: 'apps/server/src/cores/organizations/index.ts',
  },
  {
    rule: 'imports-composition',
    files: { 'apps/server/src/cores/ai/composition.ts': "export * from '../../http/app.ts';\n" },
    from: 'apps/server/src/cores/ai/composition.ts',
    to: 'apps/server/src/http/app.ts',
  },
  {
    rule: 'platform-imports-above',
    files: { 'apps/server/src/kernel/above.ts': "export const load = () => import('../cores/identity/index.ts');\n" },
    from: 'apps/server/src/kernel/above.ts',
    to: `${id}/index.ts`,
  },
  {
    rule: 'imports-not-allowed',
    files: { 'apps/web/src/server.ts': "export type K = typeof import('../../server/src/kernel/db.ts').kernel;\n" },
    from: 'apps/web/src/server.ts',
    to: 'apps/server/src/kernel/db.ts',
  },
  {
    // A workspace package reached through its node_modules symlink still counts as ours.
    rule: 'imports-not-allowed',
    files: {
      'apps/server/package.json': '{ "name": "@fx/server", "type": "module", "exports": { "./kernel": "./src/kernel/db.ts" } }\n',
      'apps/web/src/package-import.ts': "import { kernel } from '@fx/server/kernel';\nexport const k = kernel;\n",
    },
    links: { 'apps/web/node_modules/@fx/server': '../../../server' },
    from: 'apps/web/src/package-import.ts',
    to: 'apps/server/src/kernel/db.ts',
  },
  {
    // A package that exports only under the `import` condition resolves only in ESM mode.
    rule: 'imports-not-allowed',
    files: {
      'apps/server/package.json':
        '{ "name": "@fx/server", "type": "module", "exports": { "./kernel": { "import": "./src/kernel/db.ts" } } }\n',
      'apps/web/src/esm-import.ts': "import { kernel } from '@fx/server/kernel';\nexport const k = kernel;\n",
    },
    links: { 'apps/web/node_modules/@fx/server': '../../../server' },
    from: 'apps/web/src/esm-import.ts',
    to: 'apps/server/src/kernel/db.ts',
  },
  {
    // Code the image ships never imports test support: a testing folder or module, or a declared test-only folder.
    rule: 'imports-test-support',
    files: { [`${id}/testing/helpers.ts`]: 'export const h = 1;\n', [`${id}/uses-helpers.ts`]: "import { h } from './testing/helpers.ts';\nexport const u = h;\n" },
    from: `${id}/uses-helpers.ts`,
    to: `${id}/testing/helpers.ts`,
  },
  {
    rule: 'imports-test-support',
    files: { [`${id}/testing.ts`]: 'export const h = 1;\n', [`${id}/uses-module.ts`]: "import { h } from './testing.ts';\nexport const u = h;\n" },
    from: `${id}/uses-module.ts`,
    to: `${id}/testing.ts`,
  },
  {
    rule: 'imports-test-support',
    files: { [`${id}/auth-testing.ts`]: 'export const h = 1;\n', [`${id}/uses-auth.ts`]: "import { h } from './auth-testing.ts';\nexport const u = h;\n" },
    from: `${id}/uses-auth.ts`,
    to: `${id}/auth-testing.ts`,
  },
  {
    rule: 'imports-test-support',
    files: { [`${id}/harness/run.ts`]: 'export const r = 1;\n', [`${id}/uses-harness.ts`]: "import { r } from './harness/run.ts';\nexport const u = r;\n" },
    patch: (map) => {
      map.testOnly = [`${id}/harness`];
    },
    from: `${id}/uses-harness.ts`,
    to: `${id}/harness/run.ts`,
  },
  {
    rule: 'unresolved-import',
    files: { [`${id}/missing.ts`]: "export { x } from './nowhere.ts';\n" },
    from: `${id}/missing.ts`,
    to: './nowhere.ts',
  },
  {
    // A Vite asset import names a file that must exist.
    rule: 'unresolved-import',
    files: { 'apps/web/src/missing-asset.ts': "import css from './nowhere.css?url';\nexport const c = css;\n" },
    from: 'apps/web/src/missing-asset.ts',
    to: './nowhere.css?url',
  },
  {
    // An asset that exists counts as an import of the owner of its file.
    rule: 'imports-not-allowed',
    files: {
      'apps/server/src/kernel/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
      'apps/web/src/asset-import.ts': "import logo from '../../server/src/kernel/logo.svg?url';\nexport const l = logo;\n",
    },
    from: 'apps/web/src/asset-import.ts',
    to: 'apps/server/src/kernel/logo.svg',
  },
  {
    // A symlink in web does not make another owner's file web's own: the real path decides.
    rule: 'imports-not-allowed',
    files: {
      'apps/server/src/kernel/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
      'apps/web/src/linked-asset.ts': "import logo from './brand.svg?url';\nexport const l = logo;\n",
    },
    links: { 'apps/web/src/brand.svg': '../../server/src/kernel/logo.svg' },
    from: 'apps/web/src/linked-asset.ts',
    to: 'apps/server/src/kernel/logo.svg',
  },
  {
    // An asset whose real path is outside the repository fails like an unresolved import.
    rule: 'unresolved-import',
    files: { 'apps/web/src/outside-asset.ts': "import x from './outside.svg?url';\nexport const o = x;\n" },
    links: { 'apps/web/src/outside.svg': fileURLToPath(import.meta.url) },
    from: 'apps/web/src/outside-asset.ts',
    to: './outside.svg?url',
  },
  {
    rule: 'unresolved-import',
    files: { [`${id}/missing-alias.ts`]: "export { y } from '@cores/ghost/index.ts';\n" },
    from: `${id}/missing-alias.ts`,
    to: '@cores/ghost/index.ts',
  },
  {
    rule: 'unresolved-import',
    files: {
      'apps/server/package.json': '{ "name": "@fx/server", "type": "module", "exports": { "./kernel": "./src/kernel/db.ts" } }\n',
      'apps/web/src/missing-package.ts': "import type { X } from '@fx/server/nope';\nexport type Y = X;\n",
    },
    links: { 'apps/web/node_modules/@fx/server': '../../../server' },
    from: 'apps/web/src/missing-package.ts',
    to: '@fx/server/nope',
  },
  // The module of a child process or worker is named by a URL, not by an import.
  {
    rule: 'imports-sibling',
    files: { [`${id}/task-sibling.ts`]: "export const TASK = new URL('../organizations/index.ts', import.meta.url);\n" },
    from: `${id}/task-sibling.ts`,
    to: 'apps/server/src/cores/organizations/index.ts',
  },
  {
    rule: 'imports-test-support',
    files: { [`${id}/testing/task.ts`]: 'export const h = 1;\n', [`${id}/task-testing-url.ts`]: "export const TASK = new URL('testing/task.ts', import.meta.url);\n" },
    from: `${id}/task-testing-url.ts`,
    to: `${id}/testing/task.ts`,
  },
  {
    // Read as text in one place and run in another: it runs.
    rule: 'imports-sibling',
    files: {
      [`${id}/task-both.ts`]:
        "import { readFileSync } from 'node:fs';\ndeclare function run(u: URL): void;\nconst F = new URL('../organizations/index.ts', import.meta.url);\nexport const x = readFileSync(F);\nrun(F);\n",
    },
    from: `${id}/task-both.ts`,
    to: 'apps/server/src/cores/organizations/index.ts',
  },
  {
    // Constants that name each other from nested scopes: followed once each.
    rule: 'imports-sibling',
    files: {
      [`${id}/task-mutual.ts`]:
        "const a = new URL('../organizations/index.ts', import.meta.url);\nexport function g() {\n  const b = a;\n  {\n    const a = b;\n    return a;\n  }\n}\n",
    },
    from: `${id}/task-mutual.ts`,
    to: 'apps/server/src/cores/organizations/index.ts',
  },
  {
    rule: 'imports-sibling',
    files: { [`${id}/task-dirname.ts`]: "import { join } from 'node:path';\nexport const TASK = join(import.meta.dirname, '../organizations', 'index.ts');\n" },
    from: `${id}/task-dirname.ts`,
    to: 'apps/server/src/cores/organizations/index.ts',
  },
  {
    rule: 'imports-sibling',
    files: { [`${id}/task-resolve.ts`]: "export const TASK = import.meta.resolve('../organizations/index.ts');\n" },
    from: `${id}/task-resolve.ts`,
    to: 'apps/server/src/cores/organizations/index.ts',
  },
  {
    rule: 'unresolved-import',
    files: { [`${id}/task-missing.ts`]: "export const TASK = new URL('./gone.ts', import.meta.url);\n" },
    from: `${id}/task-missing.ts`,
    to: './gone.ts',
  },
  {
    rule: 'imports-unowned',
    files: { [`${id}/tool.ts`]: "export { x } from '../../../../../tools/x.ts';\n", 'tools/x.ts': 'export const x = 1;\n' },
    from: `${id}/tool.ts`,
    to: 'tools/x.ts',
  },
  {
    rule: 'owner-cycle',
    files: {
      'packages/contracts/src/back.ts': "export { kernel } from '../../../apps/server/src/kernel/db.ts';\n",
      'apps/server/src/kernel/forth.ts': "export type { Health } from '../../../../packages/contracts/src/index.ts';\n",
    },
    from: 'contracts',
    to: 'kernel',
  },
  {
    rule: 'dynamic-import',
    files: { [`${id}/dynamic.ts`]: "const name = './index.ts';\nexport const load = () => import(name);\n" },
    from: `${id}/dynamic.ts`,
    to: '<dynamic>',
  },
  // Data access.
  {
    rule: 'foreign-schema-sql',
    files: {
      [`${id}/query.ts`]:
        'declare const sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown;\n' +
        'export const q = sql`select id from "organizations".members where id = ${1}`;\n',
    },
    from: `${id}/query.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: {
      [`${id}/raw.ts`]:
        "declare const client: { query(text: string): unknown };\nexport const r = client.query('delete from ai.calls');\n",
    },
    from: `${id}/raw.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/renamed-sql.ts`]: "import { sql as q } from 'kysely';\nexport const x = q`select id from organizations.members`;\n" },
    from: `${id}/renamed-sql.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/namespace-sql.ts`]: "import * as k from 'kysely';\nexport const x = k.sql`delete from ai.calls`;\n" },
    from: `${id}/namespace-sql.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/sql-raw.ts`]: "import { sql } from 'kysely';\nexport const x = sql.raw('select * from ai.calls');\n" },
    from: `${id}/sql-raw.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/sql-table.ts`]: "import { sql as s } from 'kysely';\nexport const x = s.table('organizations.members');\n" },
    from: `${id}/sql-table.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/sql-id.ts`]: "import { sql } from 'kysely';\nexport const x = sql.id('ai', 'calls');\n" },
    from: `${id}/sql-id.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/sql-ref.ts`]: "import { sql } from 'kysely';\nexport const x = sql.ref('organizations.members.id');\n" },
    from: `${id}/sql-ref.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/compiled-raw.ts`]: "import { CompiledQuery as CQ } from 'kysely';\nexport const x = CQ.raw('update ai.calls set x = 1');\n" },
    from: `${id}/compiled-raw.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/select-from.ts`]: "declare const db: any;\nexport const x = db.selectFrom('organizations.members as m').selectAll();\n" },
    from: `${id}/select-from.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/select-from-list.ts`]: "declare const db: any;\nexport const x = db.selectFrom(['identity.users', 'ai.calls']).selectAll();\n" },
    from: `${id}/select-from-list.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/insert-into.ts`]: "declare const db: any;\nexport const x = db.insertInto('ai.calls').values({});\n" },
    from: `${id}/insert-into.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/update-table.ts`]: "declare const db: any;\nexport const x = db.updateTable('organizations.members').set({});\n" },
    from: `${id}/update-table.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/delete-from.ts`]: "declare const db: any;\nexport const x = db.deleteFrom('ai.calls');\n" },
    from: `${id}/delete-from.ts`,
    to: 'ai',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/inner-join.ts`]: "declare const db: any;\nexport const x = db.selectFrom('users').innerJoin('organizations.members as m', 'm.id', 'users.id');\n" },
    from: `${id}/inner-join.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/alias-sql.ts`]: "import { sql } from 'kysely';\nconst q = sql;\nexport const x = q`select 1 from ai.calls`;\n" },
    from: `${id}/alias-sql.ts`,
    to: "ai",
  },
  {
    rule: 'foreign-schema-sql',
    files: { [`${id}/alias-alias-sql.ts`]: "import * as k from 'kysely';\nconst q = k.sql;\nconst r = q;\nexport const x = r.raw('delete from ai.calls');\n" },
    from: `${id}/alias-alias-sql.ts`,
    to: "ai",
  },
  // SQL that reaches the driver through a constant, an object, a concatenation or a template.
  ...Object.entries({
    'query-const': "declare const client: any;\nconst Q = 'select 1 from organizations.members';\nexport const x = client.query(Q);\n",
    'query-object': "declare const client: any;\nexport const x = client.query({ text: 'select 1 from organizations.members', values: [] });\n",
    'query-concat': "declare const client: any;\nexport const x = client.query('select 1 from ' + 'organizations' + '.members');\n",
    'query-joined': "declare const client: any;\nexport const x = client.query(['select 1', 'from organizations.members'].join(' '));\n",
    'raw-const': "import { sql } from 'kysely';\nconst Q = 'delete from organizations.members';\nexport const x = sql.raw(Q);\n",
    'raw-template': "import { sql } from 'kysely';\nexport const x = (n: number) => sql.raw(`select 1 from organizations.members limit ${n}`);\n",
    'raw-concat': "import { sql } from 'kysely';\nexport const x = (n: number) => sql.raw('select 1 from ' + 'organizations.members limit ' + n);\n",
    'update-from': "declare const db: any;\nexport const x = db.updateTable('identity.users').from('organizations.members');\n",
    'dash-string': "declare const client: any;\nexport const x = client.query(\"select '--', id from organizations.members\");\n",
    'block-string': "declare const client: any;\nexport const x = client.query(\"select '/*', id from organizations.members where a = '*/'\");\n",
    // Constants of the same file, wherever a query uses them.
    'raw-table-const': "import { sql } from 'kysely';\nconst T = 'organizations.members';\nexport const x = sql.raw(`select 1 from ${T}`);\n",
    'query-table-const': "declare const client: any;\nconst T = 'organizations.members';\nexport const x = client.query('select 1 from ' + T);\n",
    'schema-const': "declare const client: any;\nexport function f() {\n  const S = 'organizations' as const;\n  return client.query(`select 1 from ${S}.members`);\n}\n",
    'select-from-const': "declare const db: any;\nconst T = 'organizations.members';\nexport const x = db.selectFrom(T);\n",
    // A fragment inside another query: every argument of sql.raw is read.
    'raw-fragment': "import { sql } from 'kysely';\nconst alias = 'm';\nexport const q = sql`select * from ${sql.raw(`organizations.members as ${alias}`)}`;\n",
    'raw-fragment-runtime': "import { sql } from 'kysely';\nexport const q = (n: string) => sql`select * from ${sql.raw(`organizations.members as ${n}`)}`;\n",
    'raw-either': "import { sql } from 'kysely';\nexport const q = (all: boolean) => sql`select * from ${sql.raw(all ? 'identity.users' : 'organizations.members')}`;\n",
    // Statements in a constant, whatever they begin with.
    'with-const': "export const Q = 'with u as (select 1) select 1 from u, organizations.members m';\n",
    'comment-const': "export const Q = '-- who belongs where\\nselect 1 from users u, organizations.members m';\n",
    'grant-const': "export const Q = 'grant select on organizations.members to mezq_app';\n",
    'do-const': "export const Q = 'do $$ begin perform organizations.f(); end $$';\n",
    'update-const': "export const Q = 'update organizations.members set id = id';\n",
    'delete-const': "export const Q = 'delete from only organizations.members';\n",
    'insert-const': "export const Q = 'insert into \"organizations\".\"members\" values ($1)';\n",
    'lock-const': "export const Q = 'lock table organizations.members in share mode';\n",
    'second-const': "export const Q = 'set role mezq_app; delete from organizations.members';\n",
    'nested-const': "export const Q = 'explain (analyze) select id from (select id from organizations.members) m';\n",
    'call-const': "export const Q = 'call organizations.sync($1)';\n",
    'function-const': "export const Q = 'select organizations.f($1)';\n",
    'update-chain-from': "declare const db: any;\nconst q = db.updateTable('identity.users').set({});\nexport const x = q.from('organizations.members');\n",
  }).map(([name, text]) => ({
    rule: 'foreign-schema-sql',
    files: { [`${id}/${name}.ts`]: text },
    from: `${id}/${name}.ts`,
    to: 'organizations',
  })),
  {
    rule: 'foreign-schema-types',
    files: { [`${id}/types.ts`]: "import type { DB } from '../../kernel/db/types/organizations.ts';\nexport type M = DB['members'];\n" },
    from: `${id}/types.ts`,
    to: 'organizations',
  },
  {
    rule: 'foreign-schema-client',
    files: { [`${id}/client.ts`]: "declare const db: { withSchema(s: string): unknown };\nexport const c = db.withSchema('ai');\n" },
    from: `${id}/client.ts`,
    to: 'ai',
  },
  {
    rule: 'dynamic-schema',
    files: {
      [`${id}/dyn-schema.ts`]:
        "declare function schemaDb(pool: unknown, schema: string): unknown;\nconst s = 'identity';\nexport const c = schemaDb(null, s);\n",
    },
    from: `${id}/dyn-schema.ts`,
    to: '<dynamic>',
  },
  {
    rule: 'foreign-schema-client',
    files: { [`${id}/renamed-schema-db.ts`]: "import { schemaDb as open } from '../../kernel/db.ts';\nexport const c = open(null, 'ai');\n" },
    from: `${id}/renamed-schema-db.ts`,
    to: "ai",
  },
  {
    rule: 'foreign-schema-client',
    files: { [`${id}/alias-schema-db.ts`]: "declare function schemaDb(pool: unknown, schema: string): unknown;\nconst open = schemaDb;\nexport const c = open(null, 'ai');\n" },
    from: `${id}/alias-schema-db.ts`,
    to: "ai",
  },
  {
    rule: 'dynamic-schema',
    files: { [`${id}/renamed-dyn-schema.ts`]: "import { schemaDb as open } from '../../kernel/db.ts';\ndeclare const s: string;\nexport const c = open(null, s);\n" },
    from: `${id}/renamed-dyn-schema.ts`,
    to: "<dynamic>",
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      [`${id}/scope.ts`]:
        'declare const sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown;\n' +
        "export const q = (org: string) => sql`select set_config('app.org_id', ${org}, false)`;\n",
    },
    from: `${id}/scope.ts`,
    to: 'set_config',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      'apps/server/src/kernel/session.ts':
        "declare const client: { query(text: string, values: unknown[]): unknown };\n" +
        "export const q = (org: string) => client.query('SELECT SET_CONFIG($1, $2, false)', ['app.org_id', org]);\n",
    },
    from: 'apps/server/src/kernel/session.ts',
    to: 'set_config',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      'apps/server/src/kernel/tenant-helper.ts':
        "declare const eb: { fn(name: string, args: unknown[]): unknown };\nexport const q = eb.fn('set_config', []);\n",
    },
    from: 'apps/server/src/kernel/tenant-helper.ts',
    to: 'set_config',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      [`${id}/set-local.ts`]:
        "declare const client: { query(text: string): unknown };\nexport const q = client.query(\"SET LOCAL app.org_id = '00000000-0000-0000-0000-000000000000'\");\n",
    },
    from: `${id}/set-local.ts`,
    to: 'set app.',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      [`${id}/set-session.ts`]:
        'declare const sql: (s: TemplateStringsArray) => unknown;\nexport const q = sql`set session app.role = reviewer`;\n',
    },
    from: `${id}/set-session.ts`,
    to: 'set app.',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      [`${id}/set-plain.ts`]: "export const q = 'set app.anything to 1';\n",
    },
    from: `${id}/set-plain.ts`,
    to: 'set app.',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      'apps/server/src/kernel/policy.ts':
        "export const policy = \"using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)\";\n",
    },
    from: 'apps/server/src/kernel/policy.ts',
    to: 'app.org_id',
  },
  {
    rule: 'tenant-context-outside-scope',
    files: { [`${id}/quoted-set.ts`]: "export const q = 'set local \"app\".\"role\" = 1';\n" },
    from: `${id}/quoted-set.ts`,
    to: "set app.",
  },
  {
    rule: 'tenant-context-outside-scope',
    files: { [`${id}/spaced-set.ts`]: "export const q = 'set app . role = 1';\n" },
    from: `${id}/spaced-set.ts`,
    to: "set app.",
  },
  {
    rule: 'tenant-context-outside-scope',
    files: { [`${id}/quoted-parts.ts`]: "export const q = 'select \"app\".\"org_id\"';\n" },
    from: `${id}/quoted-parts.ts`,
    to: "app.org_id",
  },
  {
    rule: 'tenant-context-outside-scope',
    files: { [`${id}/quoted-whole.ts`]: "export const q = 'show \"app.org_id\"';\n" },
    from: `${id}/quoted-whole.ts`,
    to: "app.org_id",
  },
  {
    rule: 'tenant-context-outside-scope',
    files: { [`${id}/spaced-read.ts`]: "export const q = 'show app . org_id';\n" },
    from: `${id}/spaced-read.ts`,
    to: "app.org_id",
  },
  {
    rule: 'tenant-context-outside-scope',
    files: {
      [`${id}/user-policy.ts`]: "export const policy = \"using (user_id = nullif(current_setting('app.user_id', true), '')::uuid)\";\n",
    },
    from: `${id}/user-policy.ts`,
    to: 'app.user_id',
  },
  // Migrations.
  {
    rule: 'migration-foreign-object',
    files: { [`${mig}/20260102000000_identity__move_fn.sql`]: "alter function identity.f(int, text) set schema organizations;\n" },
    from: `${mig}/20260102000000_identity__move_fn.sql`,
    to: "organizations",
  },
  {
    rule: 'migration-foreign-object',
    files: { [`${mig}/20260102000000_identity__move_proc.sql`]: "alter procedure identity.p() set schema ai;\n" },
    from: `${mig}/20260102000000_identity__move_proc.sql`,
    to: "ai",
  },
  {
    rule: 'migration-foreign-object',
    files: { [`${mig}/20260102000000_identity__move_routine.sql`]: "alter routine identity.r(text) set schema ai;\n" },
    from: `${mig}/20260102000000_identity__move_routine.sql`,
    to: "ai",
  },
  {
    rule: 'migration-foreign-role',
    files: { [`${mig}/20260102000000_kernel__in_role.sql`]: "create role mezq_app with login in role postgres;\n" },
    from: `${mig}/20260102000000_kernel__in_role.sql`,
    to: "postgres",
  },
  {
    rule: 'migration-foreign-role',
    files: { [`${mig}/20260102000000_kernel__in_group.sql`]: "create role mezq_app in group anon, mezq_app;\n" },
    from: `${mig}/20260102000000_kernel__in_group.sql`,
    to: "anon",
  },
  {
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_kernel__role_member.sql`]: "create role mezq_app nologin role authenticated;\n" },
    from: `${mig}/20260102000000_kernel__role_member.sql`,
    to: "authenticated",
  },
  {
    rule: 'migration-foreign-role',
    files: { [`${mig}/20260102000000_kernel__admin_member.sql`]: "create role mezq_app admin supabase_admin;\n" },
    from: `${mig}/20260102000000_kernel__admin_member.sql`,
    to: "supabase_admin",
  },
  {
    rule: 'migration-name',
    files: { [`${mig}/20260102000000_identity_users.sql`]: 'select 1;\n' },
    from: `${mig}/20260102000000_identity_users.sql`,
    to: '20260102000000_identity_users.sql',
  },
  {
    rule: 'migration-unknown-owner',
    files: { [`${mig}/20260102000000_billing__init.sql`]: 'create schema billing;\n' },
    from: `${mig}/20260102000000_billing__init.sql`,
    to: 'billing',
  },
  {
    rule: 'migration-foreign-object',
    files: { [`${mig}/20260102000000_identity__hack.sql`]: '-- adds a column\nalter table only organizations.members add column x int;\n' },
    from: `${mig}/20260102000000_identity__hack.sql`,
    to: 'organizations.members',
  },
  {
    rule: 'migration-foreign-object',
    files: { [`${mig}/20260102000000_identity__trigger.sql`]: 'create trigger t after insert on public.things for each row execute function identity.f();\n' },
    from: `${mig}/20260102000000_identity__trigger.sql`,
    to: 'public.things',
  },
  {
    rule: 'migration-unqualified',
    files: { [`${mig}/20260102000000_identity__loose.sql`]: 'create table if not exists loose (id int);\n' },
    from: `${mig}/20260102000000_identity__loose.sql`,
    to: 'loose',
  },
  {
    rule: 'migration-foreign-reference',
    files: { [`${mig}/20260102000000_identity__view.sql`]: 'create view identity.v as select id from organizations.members;\n' },
    from: `${mig}/20260102000000_identity__view.sql`,
    to: 'organizations.members',
  },
  // A comment marker inside a string is text: what follows it still counts.
  {
    rule: 'migration-foreign-reference',
    files: { [`${mig}/20260102000000_identity__dashes.sql`]: "comment on schema identity is 'a -- b'; insert into organizations.members values (1);\n" },
    from: `${mig}/20260102000000_identity__dashes.sql`,
    to: 'organizations.members',
  },
  {
    rule: 'migration-client-grant',
    files: {
      [`${mig}/20260102000000_identity__block.sql`]:
        "comment on schema identity is 'a /* b';\ngrant select on identity.users to anon;\ncomment on schema identity is 'c */ d';\n",
    },
    from: `${mig}/20260102000000_identity__block.sql`,
    to: 'identity.users',
  },
  {
    // And a quote inside a comment opens no string.
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_identity__quote.sql`]: "-- the owner's grant\ngrant select on identity.users to anon;\n-- isn't allowed\n" },
    from: `${mig}/20260102000000_identity__quote.sql`,
    to: 'identity.users',
  },
  {
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_identity__grant.sql`]: "grant select, insert on identity.users to authenticated;\n" },
    from: `${mig}/20260102000000_identity__grant.sql`,
    to: "identity.users",
  },
  {
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_identity__usage.sql`]: "grant usage on schema identity to anon;\n" },
    from: `${mig}/20260102000000_identity__usage.sql`,
    to: "schema identity",
  },
  {
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_identity__read.sql`]: "grant select on identity.users to public;\n" },
    from: `${mig}/20260102000000_identity__read.sql`,
    to: "identity.users",
  },
  {
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_identity__defaults.sql`]: "alter default privileges in schema identity grant select on tables to anon;\n" },
    from: `${mig}/20260102000000_identity__defaults.sql`,
    to: "tables",
  },
  {
    rule: 'migration-client-grant',
    files: { [`${mig}/20260102000000_kernel__member.sql`]: "grant mezq_app to authenticated;\n" },
    from: `${mig}/20260102000000_kernel__member.sql`,
    to: "authenticated",
  },
  {
    rule: 'migration-foreign-role',
    files: { [`${mig}/20260102000000_kernel__member_admin.sql`]: "grant mezq_app to postgres with admin option;\n" },
    from: `${mig}/20260102000000_kernel__member_admin.sql`,
    to: "postgres",
  },
  {
    rule: 'migration-foreign-role',
    files: { [`${mig}/20260102000000_identity__member.sql`]: "grant mezq_app to identity_reader;\n" },
    from: `${mig}/20260102000000_identity__member.sql`,
    to: "mezq_app",
  },
  {
    rule: 'migration-foreign-object',
    files: { [`${mig}/20260102000000_identity__move.sql`]: "alter table identity.users set schema organizations;\n" },
    from: `${mig}/20260102000000_identity__move.sql`,
    to: "organizations",
  },
  {
    rule: 'migration-foreign-role',
    files: { [`${mig}/20260102000000_identity__role.sql`]: 'create role mezq_app;\n' },
    from: `${mig}/20260102000000_identity__role.sql`,
    to: 'mezq_app',
  },
  // The map itself.
  {
    rule: 'unowned-file',
    files: { 'apps/server/src/stray.ts': 'export {};\n' },
    from: 'apps/server/src/stray.ts',
    to: '-',
  },
  {
    rule: 'multiple-owners',
    patch: (m) => m.owners.identity?.paths.push('apps/server/src/cores'),
    from: 'apps/server/src/cores/organizations/index.ts',
    to: 'identity,organizations',
  },
  {
    rule: 'dead-path',
    patch: (m) => m.owners.organizations?.paths.push('apps/server/src/cores/gone'),
    from: 'organizations',
    to: 'apps/server/src/cores/gone',
  },
  {
    rule: 'dead-schema',
    patch: (m) => m.owners.ai?.schemas?.push('ghost'),
    from: 'ai',
    to: 'ghost',
  },
  {
    rule: 'dead-role',
    patch: (m) => m.owners.kernel?.roles?.push('mezq_ghost'),
    from: 'kernel',
    to: 'mezq_ghost',
  },
  {
    rule: 'dead-path',
    patch: (m) => (m.generatedTypes = 'apps/server/src/kernel/gone'),
    from: 'generatedTypes',
    to: 'apps/server/src/kernel/gone',
  },
  {
    rule: 'duplicate-owner',
    patch: (m) => m.owners.organizations?.schemas?.push('identity'),
    from: 'identity',
    to: 'identity,organizations',
  },
  {
    rule: 'duplicate-owner',
    patch: (m) => {
      if (m.owners.identity) m.owners.identity.roles = ['mezq_app'];
    },
    from: 'mezq_app',
    to: 'identity,kernel',
  },
  {
    // Commented-out SQL does not make a schema or role live.
    rule: 'dead-schema',
    patch: (m) => m.owners.ai?.schemas?.push('ghost'),
    files: { [`${mig}/20260102000000_ai__note.sql`]: '-- create schema ghost;\n/* create schema ghost; */\n' },
    from: 'ai',
    to: 'ghost',
  },
  {
    rule: 'dead-schema',
    patch: (m) => m.owners.ai?.schemas?.push('ghost_ts'),
    files: { 'apps/server/src/cores/ai/notes.ts': '// create schema ghost_ts\n/* create schema ghost_ts */\nexport {};\n' },
    from: 'ai',
    to: 'ghost_ts',
  },
  {
    rule: 'dead-role',
    patch: (m) => m.owners.kernel?.roles?.push('mezq_ghost'),
    files: { [`${mig}/20260102000000_kernel__note.sql`]: '-- create role mezq_ghost;\n' },
    from: 'kernel',
    to: 'mezq_ghost',
  },
  {
    rule: 'unknown-owner-ref',
    patch: (m) => m.owners.web?.imports?.push('nobody'),
    from: 'web',
    to: 'nobody',
  },
];

describe('guardian rules', () => {
  it('find nothing in the clean fixture', () => {
    expect(runGuardians(fixture()).violations).toEqual([]);
  });

  it.each(cases)('$rule fires on its fixture ($from)', ({ rule, from, to, files, patch, links }) => {
    const report = runGuardians(fixture(files, patch, [], links));
    expect(report.unexpected).toContainEqual({ rule, from, to });
  });

  // What looks like a crossing and is not. Three schemas are ordinary words, as in the real map.
  const words = {
    patch: (m: OwnerMap) => {
      m.owners.library = { kind: 'core', level: 1, paths: ['apps/server/src/cores/library'], schemas: ['documents', 'exports', 'corpus'] };
    },
    files: { 'apps/server/src/cores/library/index.ts': 'export {};\n', [`${mig}/20260101000400_library__init.sql`]: 'create schema documents;\ncreate schema exports;\ncreate schema corpus;\n' },
  };
  it.each<[string, string, string?]>([
    ['an audit action', "export const ACTION = 'organizations.member.added';\nexport const FROM = 'documents from ./organizations.ts';\n"],
    [
      'a name inside a string or a comment of the SQL',
      "declare const client: any;\nexport const x = client.query(\"select 'organizations.members' /* organizations.members */ from identity.users -- organizations.members\");\n",
    ],
    ['a value a query binds', "import { sql } from 'kysely';\nconst ACTION = 'organizations.member.added';\nexport const x = sql`select id from identity.users where action = ${ACTION}`;\n"],
    [
      'the texts of the interface',
      "export const en = {\n  a: 'Select the documents. The others stay as they are.',\n  b: 'Delete unused exports. They can be created again.',\n  c: 'Update the corpus. Then run the regression.',\n  d: 'Select one from the documents. Others stay.',\n};\n",
      'apps/web/src/i18n/en.ts',
    ],
    ['a sentence that uses the words of SQL', "export const x = ['does not select anything from corpus.active when there is none', 'The grant is recorded on organizations.membership.created', 'cannot select the version from documents.versions'];\n"],
    ['the title of a test', "declare function it(name: string, fn: () => void): void;\nit('takes the names from organizations.members', () => undefined);\n", `${id}/names.test.ts`],
    [
      'the bytes or items of a text',
      "export const x = [Buffer.from('documents.csv'), Buffer.from('organizations.member.added'), Array.from('organizations.member.added'), Uint8Array.from('corpus.pdf' as never)];\n",
    ],
    ['a source file read as text', "import { readFileSync } from 'node:fs';\nexport const x = readFileSync(new URL('../organizations/index.ts', import.meta.url), 'utf8');\n"],
    [
      'one read through a constant or its path',
      "import { readFileSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nconst F = new URL('../organizations/index.ts', import.meta.url);\nconst P = fileURLToPath(new URL('../ai/index.ts', import.meta.url));\nexport const x = [readFileSync(F), readFileSync(P, 'utf8'), readFileSync(fileURLToPath(new URL('../ai/index.ts', import.meta.url)))];\n",
    ],
    ['a URL that is not a module', "export const x = new URL('../organizations/data.json', import.meta.url);\nexport const y = new URL('https://mezq.test/a.ts', import.meta.url);\n"],
  ])('find nothing in %s', (_name, text, file = `${id}/fine.ts`) => {
    expect(runGuardians(fixture({ ...words.files, [file]: text }, words.patch)).violations).toEqual([]);
  });
  it('have a fixture for every rule', () => {
    expect([...new Set(cases.map((c) => c.rule))].sort()).toEqual([...RULES].sort());
  });
});

describe('ratchet', () => {
  // A crossing that causes no other violation, so the entry is the only thing that excuses it.
  const crossing = cases.find((c) => c.rule === 'foreign-schema-client') as Case;
  const entry: RatchetEntry = {
    rule: crossing.rule,
    from: crossing.from,
    to: crossing.to,
    reason: 'test',
    status: 'retire',
    task: 'T99',
  };

  it('accepts a listed crossing', () => {
    const report = runGuardians(fixture(crossing.files, undefined, [entry]));
    expect(report.violations).toContainEqual({ rule: entry.rule, from: entry.from, to: entry.to });
    expect(report.unexpected).toEqual([]);
  });

  it('reports an entry that no longer happens', () => {
    expect(runGuardians(fixture({}, undefined, [entry])).stale).toEqual([entry]);
  });

  it('rejects an entry without reason, or a retire entry without its task', () => {
    expect(() => runGuardians(fixture({}, undefined, [{ ...entry, reason: '' }]))).toThrow(/invalid entry/);
    expect(() => runGuardians(fixture({}, undefined, [{ ...entry, task: undefined }]))).toThrow(/invalid entry/);
  });
});

describe('owner map validation', () => {
  it('requires a level on cores', () => {
    expect(() => runGuardians(fixture({}, (m) => delete m.owners.ai?.level))).toThrow(/level is required/);
  });

  it('accepts grants to a declared role on the owner schemas', () => {
    const grant = (m: OwnerMap) => {
      if (m.owners.identity) m.owners.identity.grants = { mezq_app: { 'schema identity': ['usage'], 'identity.users.email': ['select'] } };
    };
    expect(runGuardians(fixture({}, grant)).violations).toEqual([]);
  });

  it.each<[string, Record<string, Record<string, string[]>>, RegExp]>([
    ['another owner schema', { mezq_app: { 'organizations.members': ['select'] } }, /outside its schemas/],
    ['a role no owner declares', { anon: { 'identity.users': ['select'] } }, /which no owner declares/],
    ['truncate', { mezq_app: { 'identity.users': ['truncate'] } }, /not grantable/],
  ])('refuses grants on %s', (_name, grants, message) => {
    const patch = (m: OwnerMap) => {
      if (m.owners.identity) m.owners.identity.grants = grants;
    };
    expect(() => runGuardians(fixture({}, patch))).toThrow(message);
  });

  it.each<[string, Record<string, Record<string, unknown>>, RegExp]>([
    ['on another owner schema', { 'organizations.members': { p: policy() } }, /outside its schemas/],
    ['for a role no owner declares', { 'identity.users': { p: policy({ roles: ['public'] }) } }, /invalid/],
    ['with an unknown command', { 'identity.users': { p: policy({ command: 'merge' }) } }, /invalid/],
  ])('refuses a policy %s', (_name, policies, message) => {
    const patch = (m: OwnerMap) => {
      if (m.owners.identity) m.owners.identity.policies = policies as Owner['policies'];
    };
    expect(() => runGuardians(fixture({}, patch))).toThrow(message);
  });

  it('requires the migrator role', () => {
    expect(() => runGuardians(fixture({}, (m) => delete (m as Partial<OwnerMap>).migrator))).toThrow(/migrator is required/);
  });
});