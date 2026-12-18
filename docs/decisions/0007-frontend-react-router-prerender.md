---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: el contenido público crece hasta necesitar un CMS o blog.
---
# 0007. Frontend: React Router en modo framework, SPA autenticada y páginas públicas prerenderizadas

## Context and problem statement
La app es privada (no necesita SSR) y la landing ES/EN debe ser rápida e indexable sin un segundo proveedor de hosting.

## Considered options
* React Router en modo framework con `ssr: false` y `prerender` para las rutas públicas; Node sirve los estáticos.
* SSR completo (React Router SSR o TanStack Start).
* Astro para la landing y Vite SPA para la app.

## Decision outcome
Elegida: "React Router con prerender", porque da un router, una build y HTML estático indexable sin servidor de render.

- Rutas públicas `/es/*` y `/en/*` prerenderizadas (landing, legales, ayuda); app en `/app` como SPA.
- Tailwind CSS 4 y componentes shadcn (Base UI) copiados al repo como sistema de diseño propio; tokens en `DESIGN.md`.
- TanStack Query para datos del servidor; i18n ES/EN con catálogos tipados; tema claro y oscuro.
- Presupuestos de tamaño por ruta: la landing no carga el bundle de la app.

### Consequences
* Good: un toolchain; landing rápida.
* Bad: hay que vigilar que las rutas públicas no arrastren código de la app.
* Bad: `future.unstable_optimizeDeps` (`apps/web/react-router.config.ts`), que hace que el servidor de desarrollo analice las rutas antes de servirlas, es API inestable de React Router; al actualizarlo lo vigila el E2E de caché fría (`e2e/account-switch.spec.ts`, primera visita sin recarga ni errores).

## More information
reactrouter.com/how-to/pre-rendering; versiones a fijar en la etapa 0 con npm (2026-12-17: react-router 8.5.5, react 19.3.1, vite 8.4.4, tailwindcss 4.3.5).