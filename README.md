# Mezq

Soporte a la decisión para QA farmacéutico en la UE: revisa desviaciones, investigaciones y CAPA ya redactadas y señala huecos, contradicciones y evidencias ausentes con citas verificables. La decisión y la firma son siempre humanas.

El contexto del producto y las decisiones técnicas están en [docs/decisions/](docs/decisions/README.md).

## Requisitos

- Node 24.x (`.nvmrc`) y pnpm 10.33.0 (`packageManager`).
- Docker y Supabase CLI 3.6 para la base de datos local.

## Comandos

```sh
pnpm install --frozen-lockfile
pnpm dev          # API en http://localhost:3000 (GET /api/health)
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm check        # lint + typecheck + test + build
```

## Estructura

- `apps/server`: servicio Node (Hono sobre `@hono/node-server`). Sirve la API en `/api/*`.
- `apps/web`: frontend (esqueleto; se completa en la etapa E0, T04).
- `packages/contracts`: tipos compartidos entre web y servidor.

## Notas de toolchain

- El servidor ejecuta TypeScript directamente con el type stripping de Node 24, sin paso de compilación. Por eso `tsconfig.base.json` exige `erasableSyntaxOnly` (nada de `enum`, `namespace` ni parameter properties) e imports relativos con extensión `.ts`.
- TypeScript está fijado en 6.0.3 y no en 7.x: typescript-eslint 8.76 declara `typescript >=4.8.4 <6.1.0`. Revisar cuando typescript-eslint admita TypeScript 7.
- Node 24 está en LTS de mantenimiento hasta 04-2028. Mejora pendiente: pasar a Node 26 (LTS activo) cuando esté instalado en el equipo del propietario, actualizando `engines`, `.nvmrc` y la imagen Docker a la vez.
