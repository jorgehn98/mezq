import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import ts from 'typescript';

const CODE = /\.(?:[cm]?[jt]sx?)$/;
/** Ways to read or write the tenant context; only the tenant module may use them. */
const TENANT_CONTEXT: [form: string, pattern: RegExp][] = [
  ['set_config', /\bset_config\b/i],
  // Identifiers may be quoted (`"app"."org_id"`, `"app.org_id"`) and the dot spaced.
  ['set app.', /\bset\s+(?:session\s+|local\s+)?"?app"?\s*\./i],
  ['app.org_id', /(?<![\w$])"?app"?\s*\.\s*"?org_id(?![\w$])/i],
  ['app.user_id', /(?<![\w$])"?app"?\s*\.\s*"?user_id(?![\w$])/i],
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
   * ref/id`, `CompiledQuery.raw`, `.query()` and the table argument of query-builder methods. Also any
   * string, template or concatenation that reads as SQL, wherever it is written: a constant or a query
   * object reaches the driver too.
   */
  sqlTexts: string[];
  /** Schema names given to `schemaDb(pool, schema)` or `.withSchema(schema)`; null when not a literal. */
  schemaArgs: (string | null)[];
  /**
   * Tenant-context forms (`set_config`, `SET [SESSION|LOCAL] app.`, `app.org_id`, `app.user_id`) named by any string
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

/** The literal text of a string, a template or a `+` concatenation, with ` ? ` for each part known only at runtime. */
function textOf(node: ts.Expression): string {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isTemplateLiteral(node)) return templateText(node);
  if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
  return isConcatenation(node) ? textOf(node.left) + textOf(node.right) : ' ? ';
}

const isConcatenation = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/**
 * Text that reads as SQL: it starts like a statement, or a clause of it names a schema-qualified
 * table. A dotted name alone does not count: audit actions (`corpus.release.activated`) look the same.
 */
const SQL_TEXT =
  /^\s*(?:select|insert|update|delete|merge|truncate|call)\b|\b(?:from|join|into|update|using|table)\s+(?:only\s+)?"?[a-z_][a-z0-9_]*"?\."?[a-z_]/i;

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
  'from',
]);

/**
 * The module a child process or a worker runs, named as `new URL('./task.ts', import.meta.url)`: it
 * runs like an import. A source file that is only read as text (`readFileSync(new URL(…))`) is not.
 */
function taskModule(node: ts.Node): string | undefined {
  if (!ts.isNewExpression(node) || nameOf(node.expression) !== 'URL') return undefined;
  const [path, base] = node.arguments ?? [];
  if (!path || !ts.isStringLiteralLike(path) || !/^(?![a-z]+:|\/).*\.ts$/i.test(path.text)) return undefined;
  if (base?.getText() !== 'import.meta.url') return undefined;
  const read = ts.isCallExpression(node.parent) && /^readFile(?:Sync)?$/.test(nameOf(node.parent.expression) ?? '');
  return read ? undefined : path.text;
}

type Bound = 'sql' | 'CompiledQuery' | 'schemaDb';

/**
 * Local names bound to kysely's `sql` and `CompiledQuery` and to the kernel's `schemaDb`: renamed
 * imports, kysely namespace imports and local aliases (`const q = sql`, `const r = q`). A bare
 * `sql` or `schemaDb` identifier always counts, so local helpers of that name are read too.
 */
function bindingsOf(source: ts.SourceFile) {
  const bound: Record<Bound, Set<string>> = {
    sql: new Set(['sql']),
    CompiledQuery: new Set(['CompiledQuery']),
    schemaDb: new Set(['schemaDb']),
  };
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const fromKysely = statement.moduleSpecifier.text === 'kysely';
    const bindings = statement.importClause?.namedBindings;
    if (fromKysely && bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (imported === 'schemaDb' || (fromKysely && (imported === 'sql' || imported === 'CompiledQuery'))) {
          bound[imported].add(element.name.text);
        }
      }
    }
  }
  const is = (expr: ts.Expression, name: Bound): boolean =>
    ts.isIdentifier(expr)
      ? bound[name].has(expr.text)
      : ts.isPropertyAccessExpression(expr) &&
        expr.name.text === name &&
        // A namespace import of kysely, or of any module for schemaDb.
        (name === 'schemaDb' || (ts.isIdentifier(expr.expression) && namespaces.has(expr.expression.text)));
  // Aliases can chain, so collect them until a pass adds nothing.
  const aliases: [string, ts.Expression][] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      aliases.push([node.name.text, node.initializer]);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [alias, value] of aliases) {
      for (const name of ['sql', 'CompiledQuery', 'schemaDb'] as const) {
        if (!bound[name].has(alias) && is(value, name)) {
          bound[name].add(alias);
          grew = true;
        }
      }
    }
  }
  /** Whether `expr` is `name` under any local name. */
  return is;
}

/**
 * Reads each code file's syntax tree once: static, dynamic and type-only imports and re-exports,
 * resolved with the file's tsconfig (so path aliases and workspace packages count), plus the SQL
 * and schema names the data-access rules need.
 */
export function scanFiles(root: string, files: string[]): FileFacts[] {
  const optionsCache = new Map<string, ts.CompilerOptions>();
  const packages = workspacePackages(root);
  const realRoot = realpathSync(root);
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
      const isKysely = bindingsOf(source);
      const literal = (arg: ts.Expression | undefined) => (arg && ts.isStringLiteralLike(arg) ? arg.text : undefined);
      const facts: FileFacts = { file, imports: [], dynamicImports: 0, sqlTexts: [], schemaArgs: [], tenantContext: [], unresolved: [], literals: [] };

      /** A file named by its path: it must exist, and its real path decides the owner it counts as an import of. */
      const addFile = (specifier: string, path: string) => {
        let real: string;
        try {
          real = realpathSync(path);
        } catch {
          facts.unresolved.push(specifier);
          return;
        }
        const rel = toPosix(relative(realRoot, real));
        if (rel.startsWith('..') || isAbsolute(rel)) facts.unresolved.push(specifier);
        else if (rel.split('/').includes('node_modules')) facts.imports.push({ external: true });
        else facts.imports.push({ external: false, target: rel });
      };

      const addImport = (usage: ts.StringLiteralLike) => {
        const specifier = usage.text;
        // A Vite asset import (`./app.css?url`) names a file, not a module, so TypeScript cannot resolve
        // it. A relative one is checked here: the file must exist, and its real path (through any
        // symlink) decides the owner it counts as an import of. A file outside the repository is not
        // ours to own, so it fails like any unresolved internal import. Through an alias an asset
        // stays unresolved, so asset imports have to be relative.
        const asset = /^(\.{1,2}\/[^?]+)\?[\w&=]*$/.exec(specifier);
        if (asset?.[1]) {
          addFile(specifier, join(dirname(abs), asset[1]));
          return;
        }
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
        if (ts.isStringLiteral(node) || ts.isTemplateLiteral(node) || isConcatenation(node)) {
          const text = textOf(node);
          if (SQL_TEXT.test(text)) facts.sqlTexts.push(text);
        }
        const task = taskModule(node);
        if (task !== undefined) addFile(task, join(dirname(abs), task));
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
          const schemaArg = isKysely(node.expression, 'schemaDb')
            ? second
            : callee === 'withSchema'
              ? first
              : undefined;
          if (schemaArg) facts.schemaArgs.push(ts.isStringLiteralLike(schemaArg) ? schemaArg.text : null);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return facts;
    });
}
