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
  /** `import(expr)` whose argument is not a string literal. */
  dynamicImports: number;
  /** Text of `sql\`…\`` templates and of literal `.query(…)` arguments. */
  sqlTexts: string[];
  /** Schema names given to `schemaDb(pool, schema)` or `.withSchema(schema)`; null when not a literal. */
  schemaArgs: (string | null)[];
  /**
   * Tenant-context forms (`set_config`, `SET [SESSION|LOCAL] app.`, `app.org_id`) named by any string
   * or template literal: SQL text, `.query()`, `sql`, `fn('set_config')`.
   */
  tenantContext: string[];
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

/**
 * Reads each code file's syntax tree once: static, dynamic and type-only imports and re-exports,
 * resolved with the file's tsconfig (so path aliases and workspace packages count), plus the SQL
 * and schema names the data-access rules need.
 */
export function scanFiles(root: string, files: string[]): FileFacts[] {
  const optionsCache = new Map<string, ts.CompilerOptions>();
  return files
    .filter((f) => CODE.test(f))
    .map((file) => {
      const abs = join(root, file);
      const source = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
      const options = compilerOptionsFor(root, file, optionsCache);
      const facts: FileFacts = { file, imports: [], dynamicImports: 0, sqlTexts: [], schemaArgs: [], tenantContext: [] };

      const addImport = (specifier: string) => {
        const resolved = ts.resolveModuleName(specifier, abs, options, ts.sys).resolvedModule;
        if (!resolved) return facts.imports.push({ external: !specifier.startsWith('.') });
        // The real path decides, not `isExternalLibraryImport`: TypeScript sets that flag for workspace
        // packages too, because they are reached through a node_modules symlink.
        const rel = toPosix(relative(root, resolved.resolvedFileName));
        const external = rel.startsWith('..') || rel.split('/').includes('node_modules');
        facts.imports.push(external ? { external } : { external, target: rel });
      };

      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node)) {
          for (const [form, pattern] of TENANT_CONTEXT) {
            if (pattern.test(node.text) && !facts.tenantContext.includes(form)) facts.tenantContext.push(form);
          }
        }
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          addImport(node.moduleSpecifier.text);
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteral(node.moduleReference.expression)
        ) {
          addImport(node.moduleReference.expression.text);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
          addImport(node.argument.literal.text);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const [arg] = node.arguments;
          if (arg && ts.isStringLiteralLike(arg)) addImport(arg.text);
          else facts.dynamicImports++;
        } else if (ts.isTaggedTemplateExpression(node) && nameOf(node.tag) === 'sql') {
          facts.sqlTexts.push(templateText(node.template));
        } else if (ts.isCallExpression(node)) {
          const callee = nameOf(node.expression);
          const [first, second] = node.arguments;
          if (callee === 'query' && ts.isPropertyAccessExpression(node.expression) && first) {
            if (ts.isStringLiteral(first)) facts.sqlTexts.push(first.text);
            else if (ts.isTemplateLiteral(first)) facts.sqlTexts.push(templateText(first));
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
