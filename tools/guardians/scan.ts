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
   * ref/id`, `CompiledQuery.raw`, `.query()` and the table argument of query-builder methods.
   */
  sqlTexts: string[];
  /**
   * Every string, template, concatenation and joined list, whole: a constant or a query object reaches
   * the driver too. data-access.ts tells the ones that are SQL.
   */
  texts: string[];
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

const isConcatenation = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** `['select 1', 'from x'].join(' ')`. */
const isJoinedList = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join' && ts.isArrayLiteralExpression(node.expression.expression);

/** The value of the `const` of this file a name stands for, from the nearest scope that declares it. */
function constantOf(id: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node = id.parent; scope !== undefined; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text)) return undefined;
    if (!ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isCaseOrDefaultClause(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const found = statement.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === id.text);
      if (found) return statement.declarationList.flags & ts.NodeFlags.Const ? found.initializer : undefined;
    }
  }
  return undefined;
}

/**
 * The text an expression gives, as far as this file says: strings, templates, concatenations, joined
 * lists, both sides of a choice, and the constants of the file they name. ` ? ` stands for the rest.
 */
function textOf(node: ts.Expression, depth = 0): string {
  const unknown = ' ? ';
  if (depth > 20) return unknown;
  const inner = (e: ts.Expression) => textOf(e, depth + 1);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => inner(s.expression) + s.literal.text).join('');
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return inner(node.expression);
  if (isConcatenation(node)) return inner(node.left) + inner(node.right);
  if (ts.isConditionalExpression(node)) return `${inner(node.whenTrue)} ${inner(node.whenFalse)}`;
  if (isJoinedList(node)) {
    const list = (node.expression as ts.PropertyAccessExpression).expression as ts.ArrayLiteralExpression;
    return list.elements.map(inner).join(node.arguments[0] ? inner(node.arguments[0]) : ',');
  }
  const value = ts.isIdentifier(node) ? constantOf(node) : undefined;
  return value ? inner(value) : unknown;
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
/** The methods that begin a query: `.from()` names a table only after one of them (not in `Buffer.from`). */
const QUERY_STARTS = new Set(['selectFrom', 'insertInto', 'replaceInto', 'updateTable', 'deleteFrom', 'mergeInto']);

/** Whether a method is called on a query being built, in the same chain or through a constant of the file. */
function onQuery(target: ts.Expression): boolean {
  let node: ts.Expression | undefined = target;
  for (let depth = 0; node && depth < 200; depth++) {
    if (ts.isCallExpression(node)) {
      if (QUERY_STARTS.has(nameOf(node.expression) ?? '')) return true;
      node = node.expression;
    } else if (ts.isPropertyAccessExpression(node)) node = node.expression;
    else node = ts.isIdentifier(node) ? constantOf(node) : undefined;
  }
  return false;
}

/**
 * The module a child process or a worker runs, by its path from the file that names it:
 * `new URL('./task.ts', import.meta.url)`, `import.meta.resolve('./task.ts')` or
 * `join(import.meta.dirname, 'task.ts')`. It runs like an import, unless the file is only read as text.
 */
function taskModule(node: ts.Node): string | undefined {
  let parts: readonly ts.Expression[] = [];
  if (ts.isNewExpression(node) && nameOf(node.expression) === 'URL') {
    const [path, base] = node.arguments ?? [];
    if (path && base?.getText() === 'import.meta.url') parts = [path];
  } else if (ts.isCallExpression(node)) {
    if (node.expression.getText() === 'import.meta.resolve') parts = node.arguments;
    else if (/^(?:join|resolve)$/.test(nameOf(node.expression) ?? '') && node.arguments[0]?.getText() === 'import.meta.dirname') parts = node.arguments.slice(1);
  }
  if (parts.length === 0 || !parts.every((p) => ts.isStringLiteralLike(p))) return undefined;
  const path = parts.map((p) => p.text).join('/');
  if (!/^(?![a-z]+:|\/).*\.ts$/i.test(path) || (ts.isCallExpression(node) && node.expression.getText() === 'import.meta.resolve' && !path.startsWith('.'))) return undefined;
  return onlyRead(node) ? undefined : path;
}

/** Whether a file's URL or path only ever goes to `readFile` or `readFileSync`, directly, through `fileURLToPath` or a constant that no other file sees. */
function onlyRead(node: ts.Node, seen = new Set<ts.Node>()): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  const { parent } = node;
  if (ts.isCallExpression(parent) && parent.expression !== node) {
    const callee = nameOf(parent.expression) ?? '';
    return /^readFile(?:Sync)?$/.test(callee) || (callee === 'fileURLToPath' && onlyRead(parent, seen));
  }
  if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name) || ts.getCombinedModifierFlags(parent) & ts.ModifierFlags.Export) return false;
  const { name } = parent;
  const uses: ts.Identifier[] = [];
  const collect = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n !== name && n.text === name.text) uses.push(n);
    ts.forEachChild(n, collect);
  };
  collect(node.getSourceFile());
  return uses.length > 0 && uses.every((use) => onlyRead(use, seen));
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
      const facts: FileFacts = { file, imports: [], dynamicImports: 0, sqlTexts: [], texts: [], schemaArgs: [], tenantContext: [], unresolved: [], literals: [] };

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
        if (ts.isStringLiteral(node) || ts.isTemplateLiteral(node) || isConcatenation(node) || isJoinedList(node)) {
          // What a tagged template interpolates is a value it binds, not text.
          facts.texts.push(ts.isTemplateLiteral(node) && ts.isTaggedTemplateExpression(node.parent) ? templateText(node) : textOf(node));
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
              const config = ts.isObjectLiteralExpression(first) ? first.properties.find((p) => p.name?.getText() === 'text') : undefined;
              const text = config && (ts.isPropertyAssignment(config) ? config.initializer : ts.isShorthandPropertyAssignment(config) ? config.name : undefined);
              facts.sqlTexts.push(textOf(text ?? first));
            }
            // sql.id('schema', 'table') names one identifier in parts.
            if (SQL_HELPERS.has(method) && isKysely(target, 'sql')) facts.sqlTexts.push(node.arguments.map((a) => textOf(a)).join(method === 'id' ? '.' : ' '));
            if (method === 'raw' && isKysely(target, 'CompiledQuery') && first) facts.sqlTexts.push(textOf(first));
            if (first && (TABLE_METHODS.has(method) || (method === 'from' && onQuery(target)))) {
              const tables = ts.isArrayLiteralExpression(first) ? [...first.elements] : [first];
              facts.sqlTexts.push(...tables.map((t) => textOf(t)));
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
