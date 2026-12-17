import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Checks the real build output. Run `pnpm build` first (`pnpm check` does).
const client = fileURLToPath(new URL('../dist/client', import.meta.url));
const envExample = fileURLToPath(new URL('../../../.env.example', import.meta.url));
if (!existsSync(join(client, 'index.html'))) throw new Error('apps/web/dist/client is missing: run pnpm build first');

const read = (url: string) => readFileSync(join(client, url), 'utf8');
const files = readdirSync(client, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(?:html|js|css|json|svg|txt|map)$/.test(f));

/** Source modules per client chunk, written by the mezq:chunk-modules plugin in vite.config.ts. */
const chunks = JSON.parse(readFileSync(new URL('../dist/client-chunks.json', import.meta.url), 'utf8')) as Record<
  string,
  string[]
>;
const modulesOf = (url: string) => chunks[url.replace(/^\//, '')] ?? [];

/** Every JS file a document loads at startup: its scripts and preloads, then their static imports. */
function loadedBy(htmlPath: string): Set<string> {
  const html = read(htmlPath);
  const queue = [
    ...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g),
    ...html.matchAll(/<script[^>]+src="([^"]+)"/g),
    ...html.matchAll(/import\s*"([^"]+\.js)"/g),
  ].map((m) => m[1] ?? '');
  const seen = new Set<string>();
  while (queue.length > 0) {
    const url = queue.pop() as string;
    if (seen.has(url)) continue;
    seen.add(url);
    // Static imports only (`import"./x.js"`, `from"./x.js"`): dynamic import() is loaded on demand.
    for (const [, spec] of read(url).matchAll(/(?:\bfrom|\bimport)\s*"(\.\/[^"]+\.js)"/g)) {
      queue.push(new URL(spec ?? '', `http://x${url}`).pathname);
    }
  }
  return seen;
}

// What only the authenticated app may load: its screens and its data layer.
const APP_ONLY = [/^src\/app\//, /@tanstack\//];

describe('route bundles', () => {
  const all = Object.values(chunks).flat();

  it('the chunk map knows the app modules, so the check below is not vacuous', () => {
    expect(all).toContain('src/app/layout.tsx');
    expect(all.some((id) => /@tanstack\//.test(id))).toBe(true);
  });

  it.each(['es/index.html', 'en/index.html'])('%s loads no /app code', (page) => {
    const modules = [...loadedBy(page)].flatMap(modulesOf);
    expect(modules).toContain('src/site/landing.tsx');
    expect(modules.filter((id) => APP_ONLY.some((re) => re.test(id)))).toEqual([]);
  });
});

describe('secrets', () => {
  // Shapes of credentials this project uses or could leak, plus the example values in .env.example.
  const patterns: [string, RegExp][] = [
    ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['JWT', /eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/],
    ['Supabase secret key', /sb_secret_[\w-]{10,}/],
    ['service role', /service_role/i],
    ['OpenRouter key', /sk-or-v1-[\w]{20,}/],
    ['API key', /\bsk-[A-Za-z0-9_-]{20,}/],
    ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
    ['database URL with password', /postgres(?:ql)?:\/\/[^\s:"'`/]+:[^\s@"'`]+@/],
  ];
  const exampleValues = readFileSync(envExample, 'utf8')
    .split('\n')
    .map((line) => /^([A-Z0-9_]+)=(.+)$/.exec(line.trim()))
    .filter((m): m is RegExpExecArray => m !== null && /PASSWORD|SECRET|KEY|TOKEN|URL/.test(m[1] ?? ''))
    .map((m) => m[2] ?? '');

  it('reads the example values to look for', () => {
    expect(exampleValues).toContain('mezq_app_local');
  });

  it.each(files)('%s contains no secret', (file) => {
    const text = read(file);
    expect(patterns.filter(([, re]) => re.test(text)).map(([name]) => name)).toEqual([]);
    expect(exampleValues.filter((value) => text.includes(value))).toEqual([]);
  });
});
