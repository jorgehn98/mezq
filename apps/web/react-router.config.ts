import type { Config } from '@react-router/dev/config';

// Decision 0007: no runtime SSR. The public pages are rendered at build time; every other path
// (the app under /app) hydrates from the SPA fallback, dist/client/index.html.
export default {
  appDirectory: 'src',
  buildDirectory: 'dist',
  ssr: false,
  prerender: ['/es', '/en'],
  // The dev server scans the client entry and every route module for dependencies before serving
  // them; otherwise Vite discovers them on the first visit of /app and reloads it mid-load.
  future: { unstable_optimizeDeps: true },
} satisfies Config;
