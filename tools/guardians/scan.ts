import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import ts from 'typescript';

const CODE = /\.(?:[cm]?[jt]sx?)$/;
/** Ways to read or write the tenant context; only the tenant module may use them. */
const TENANT_CONTEXT: [form: string, pattern: RegExp][] = [
  ['set_config', /\bset_config\b/i],
  ['set app.', /\bset\s+(?:session\s+|local\s+)?app\./i],
  ['app.org_id', /\bapp\.org_id\b/i],
];

export interface ImportFact {
  /** Repo-relative target, or undefined when it resolves outside the repo or not at all. */
  target?: string;
  external: boolean;
}

export interface FileFacts {
  file: string;
  imports: ImportFact[];
  /** Workspace-internal specifiers (relative, `#`, workspace packages, path aliases) that resolve to nothing. */
  unresolved: string[];
  /** `import(expr)` whose argument is not a string literal. */
  dynamicImports: number;
  /**
   * SQL and table names from literals: kysely `sql` templates (under any local name), `sql.raw/table/
   * ref/id`, `CompiledQuery.raw`, `.query()` and the table argument of query-builder methods.
   */
  sqlTexts: string[];
  /** Schema names given to `schemaDb(pool, schema)` or `.withSchema(schema)`; null when not a literal. */
  schemaArgs: (string | null)[];
  /**
   * Tenant-context forms (`set_config`, `SET [SESSION|LOCAL] app.`, `app.org_id`) named by any string
   * or template literal: SQL text, `.query()`, `sql`, `fn('set_config')`.
   */
  tenantContext: string[];
  /** Text of every string and template literal, the only place SQL can live in code. */
  literals: string[];
}

const toPosix = (p: string) => p.split(sep).join('/');

/** Repo-relative paths of every file under `dir` (recursively), or none if it does not exist. */
export function listFiles(root: string, dir: string): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return [];
  return readdirSync(abs, { recursive: true, encoding: 'utf8' })
    .map((f) => join(abs, f))
    .filter((f) => statSync(f).isFile())
    .map((f) => toPosix(relative(root, f)))
    .sort();
}

/** Every file under `apps/*\/src` and `packages/*\/src`: the application code the map must cover. */
export function sourceFiles(root: string): string[] {
  return ['apps', 'packages'].flatMap((group) =>
    existsSync(join(root, group))
      ? readdirSync(join(root, group)).flatMap((pkg) => listFiles(root, `${group}/${pkg}/src`))
      : [],
  );
}

/** Names of the root, apps/* and packages/* package.json files: imports of these are ours. */
function workspacePackages(root: string): string[] {
  const manifests = [join(root, 'package.json')];
  for (const group of ['apps', 'packages']) {
    if (!existsSync(join(root, group))) continue;
    for (const pkg of readdirSync(join(root, group))) manifests.push(join(root, group, pkg, 'package.json'));
  }
  return manifests
    .filter((m) => existsSync(m))
    .map((m) => (JSON.parse(readFileSync(m, 'utf8')) as { name?: string }).name)
    .filter((name): name is string => typeof name === 'string');
}

/** Whether `specifier` points inside the workspace, so failing to resolve it is an error, not a package we lack. */
function isInternal(specifier: string, options: ts.CompilerOptions, packages: string[]): boolean {
  if (/^[./#]/.test(specifier)) return true;
  if (packages.some((name) => specifier === name || specifier.startsWith(`${name}/`))) return true;
  return Object.keys(options.paths ?? {}).some((pattern) => {
    const star = pattern.indexOf('*');
    return star < 0
      ? specifier === pattern
      : specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  });
}

/** Options of the nearest tsconfig.json between the file and the repo root, or TypeScript's defaults. */
function compilerOptionsFor(root: string, file: string, cache: Map<string, ts.CompilerOptions>): ts.CompilerOptions {
  for (let dir = dirname(join(root, file)); ; dir = dirname(dir)) {
    const cached = cache.get(dir);
    if (cached) return cached;
    const config = join(dir, 'tsconfig.json');
    if (existsSync(config)) {
      const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (d) => {
          throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        },
      });
      const options = parsed?.options ?? {};
      cache.set(dir, options);
      return options;
    }
    if (relative(root, dir) === '' || dirname(dir) === dir) return {};
  }
}

function templateText(node: ts.TemplateLiteral): string {
  return ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : node.head.text + node.templateSpans.map((s) => ` ? ${s.literal.text}`).join('');
}

const nameOf = (expr: ts.Expression): string | undefined =>
  ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined;

/** `sql.<helper>(…)` calls whose literal arguments name tables or carry SQL. */
const SQL_HELPERS = new Set(['raw', 'table', 'ref', 'id']);
/** Query-builder methods whose first argument names a table, possibly schema-qualified. */
const TABLE_METHODS = new Set([
  'selectFrom',
  'insertInto',
  'replaceInto',
  'updateTable',
  'deleteFrom',
  'mergeInto',
  'innerJoin',
  'leftJoin',
  'rightJoin',
  'fullJoin',
  'crossJoin',
  'innerJoinLateral',
  'leftJoinLateral',
  'crossJoinLateral',
  'using',
]);

/**
 * Local names bound to kysely's `sql` and `CompiledQuery`, renamed or not, and kysely namespace
 * imports. A bare `sql` identifier always counts, so local SQL helpers are read too.
 */
function kyselyBindings(source: ts.SourceFile) {
  const bound = { sql: new Set(['sql']), CompiledQuery: new Set(['CompiledQuery']), namespaces: new Set<string>() };
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== 'kysely') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) bound.namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (imported === 'sql' || imported === 'CompiledQuery') bound[imported].add(element.name.text);
      }
    }
  }
  /** Whether `expr` is kysely's `name` (`sql` or `CompiledQuery`) under any local name. */
  return (expr: ts.Expression, name: 'sql' | 'CompiledQuery'): boolean =>
    ts.isIdentifier(expr)
      ? bound[name].has(expr.text)
      : ts.isPropertyAccessExpression(expr) &&
        expr.name.text === name &&
        ts.isIdentifier(expr.expression) &&
        bound.namespaces.has(expr.expression.text);
}

/**
 * Reads each code file's syntax tree once: static, dynamic and type-only imports and re-exports,
 * resolved with the file's tsconfig (so path aliases and workspace packages count), plus the SQL
 * and schema names the data-access rules need.
 */
export function scanFiles(root: string, files: string[]): FileFacts[] {
  const optionsCache = new Map<string, ts.CompilerOptions>();
  const packages = workspacePackages(root);
  return files
    .filter((f) => CODE.test(f))
    .map((file) => {
      const abs = join(root, file);
      const options = compilerOptionsFor(root, file, optionsCache);
      // NodeNext resolves `import` and `require` with different export conditions, so the file's module
      // format is set here and each import is resolved in the mode of its own syntax.
      const source = ts.createSourceFile(
        abs,
        readFileSync(abs, 'utf8'),
        {
          languageVersion: ts.ScriptTarget.Latest,
          impliedNodeFormat: ts.getImpliedNodeFormatForFile(abs, undefined, ts.sys, options),
        },
        true,
      );
      const isKysely = kyselyBindings(source);
      const literal = (arg: ts.Expression | undefined) => (arg && ts.isStringLiteralLike(arg) ? arg.text : undefined);
      const facts: FileFacts = { file, imports: [], dynamicImports: 0, sqlTexts: [], schemaArgs: [], tenantContext: [], unresolved: [], literals: [] };

      const addImport = (usage: ts.StringLiteralLike) => {
        const specifier = usage.text;
        const mode = ts.getModeForUsageLocation(source, usage, options);
        const resolved = ts.resolveModuleName(specifier, abs, options, ts.sys, undefined, undefined, mode).resolvedModule;
        if (!resolved) {
          if (isInternal(specifier, options, packages)) facts.unresolved.push(specifier);
          else facts.imports.push({ external: true });
          return;
        }
        // The real path decides, not `isExternalLibraryImport`: TypeScript sets that flag for workspace
        // packages too, because they are reached through a node_modules symlink.
        const rel = toPosix(relative(root, resolved.resolvedFileName));
        const external = rel.startsWith('..') || rel.split('/').includes('node_modules');
        facts.imports.push(external ? { external } : { external, target: rel });
      };

      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node)) {
          facts.literals.push(node.text);
          for (const [form, pattern] of TENANT_CONTEXT) {
            if (pattern.test(node.text) && !facts.tenantContext.includes(form)) facts.tenantContext.push(form);
          }
        }
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          addImport(node.moduleSpecifier);
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteral(node.moduleReference.expression)
        ) {
          addImport(node.moduleReference.expression);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
          addImport(node.argument.literal);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const [arg] = node.arguments;
          if (arg && ts.isStringLiteralLike(arg)) addImport(arg);
          else facts.dynamicImports++;
        } else if (ts.isTaggedTemplateExpression(node) && isKysely(node.tag, 'sql')) {
          facts.sqlTexts.push(templateText(node.template));
        } else if (ts.isCallExpression(node)) {
          const callee = nameOf(node.expression);
          const [first, second] = node.arguments;
          if (ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.text;
            const target = node.expression.expression;
            if (method === 'query' && first) {
              if (ts.isStringLiteral(first)) facts.sqlTexts.push(first.text);
              else if (ts.isTemplateLiteral(first)) facts.sqlTexts.push(templateText(first));
            }
            if (SQL_HELPERS.has(method) && isKysely(target, 'sql')) {
              // sql.id('schema', 'table') names one identifier in parts.
              const parts = method === 'id' ? node.arguments.map(literal) : [literal(first)];
              if (parts.every((p) => p !== undefined)) facts.sqlTexts.push(parts.join('.'));
            }
            if (method === 'raw' && isKysely(target, 'CompiledQuery') && literal(first) !== undefined) {
              facts.sqlTexts.push(literal(first) as string);
            }
            if (TABLE_METHODS.has(method) && first) {
              const tables = ts.isArrayLiteralExpression(first) ? first.elements.map(literal) : [literal(first)];
              for (const table of tables) if (table !== undefined) facts.sqlTexts.push(table);
            }
          }
          const schemaArg = callee === 'schemaDb' ? second : callee === 'withSchema' ? first : undefined;
          if (schemaArg) facts.schemaArgs.push(ts.isStringLiteralLike(schemaArg) ? schemaArg.text : null);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return facts;
    });
}
