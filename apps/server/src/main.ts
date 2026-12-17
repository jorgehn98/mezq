import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './http/app.ts';
import { loadWebBuild } from './http/static.ts';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port <= 0) throw new Error('PORT must be a positive integer');

// `pnpm build` writes the web app here. During `pnpm dev` Vite serves it instead.
const webRoot = fileURLToPath(new URL('../../web/dist/client', import.meta.url));
const web = existsSync(webRoot) ? loadWebBuild(webRoot) : undefined;
if (!web) console.warn('web build not found (run pnpm build): serving /api only');

const server = serve({ fetch: createApp({ web }).fetch, port }, (info) => {
  console.log(`mezq server listening on :${info.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
