import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

/**
 * Writes dist/client-chunks.json: the source modules inside each client chunk. test/build.test.ts
 * uses it to prove the public pages load no /app code, even when Rolldown moves that code into a
 * shared chunk. It sits outside dist/client, so the server never serves it.
 */
function chunkModules(): Plugin {
  return {
    name: 'mezq:chunk-modules',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    writeBundle(options, bundle) {
      const chunks = Object.fromEntries(
        Object.values(bundle).flatMap((out) =>
          out.type === 'chunk'
            ? [[out.fileName, out.moduleIds.filter((id) => !id.startsWith('\0')).map((id) => relative(root, id))]]
            : [],
        ),
      );
      writeFileSync(join(options.dir ?? 'dist/client', '..', 'client-chunks.json'), JSON.stringify(chunks, null, 2));
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), reactRouter(), chunkModules()],
  resolve: { alias: { '~': fileURLToPath(new URL('./src', import.meta.url)) } },
  // `pnpm dev`: the browser talks to one origin; Vite forwards the API to the Node server, which reads PORT too.
  server: { proxy: { '/api': `http://localhost:${process.env.PORT ?? 3000}` } },
});
