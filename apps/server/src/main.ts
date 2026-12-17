import { serve } from '@hono/node-server';
import { createApp } from './http/app.ts';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port <= 0) throw new Error('PORT must be a positive integer');

const server = serve({ fetch: createApp().fetch, port }, (info) => {
  console.log(`mezq server listening on :${info.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
