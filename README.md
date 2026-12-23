# Mezq

Soporte a la decisión para QA farmacéutico en la UE: revisa desviaciones, investigaciones y CAPA ya redactadas y señala huecos, contradicciones y evidencias ausentes con citas verificables. La decisión y la firma son siempre humanas.

El contexto del producto y las decisiones técnicas están en [docs/decisions/](docs/decisions/README.md).

## Requisitos

- Node 24.x (`.nvmrc`) y pnpm 10.34.10 (`packageManager`).
- Docker y Supabase CLI 3.6 para la base de datos local.

## Comandos

```sh
pnpm install --frozen-lockfile
pnpm db:start        # Supabase local (Docker); aplica migraciones pendientes sin borrar datos
pnpm dev             # web y API en http://localhost:5173 (Vite reenvía /api al servidor en :3000)
pnpm lint
pnpm typecheck
pnpm test            # tests unitarios
pnpm test:db         # tests contra el stack local (necesita pnpm db:start) y ClamAV, que arrancan y paran ellos en Docker
pnpm guardians       # límites entre propietarios (owners.json, ratchet.json)
pnpm db:types        # regenera los tipos de Kysely por esquema
pnpm db:types:check  # falla si los tipos versionados no coinciden con la base
pnpm db:reset        # reconstruye solo la base local desde las migraciones (borra sus datos)
pnpm audit:verify --stream <org|platform> | --all [--local]   # verifica las cadenas de auditoría de MEZQ_AUDIT_VERIFY_DATABASE_URL o, con --local, del stack local (AUD-D7)
pnpm signatures:verify --org <org> | --all [--local]          # compara cada firma y devolución con su evento de auditoría (REV-D8)
pnpm ops:grant-operator --email <correo> --name "<nombre>"   # da el rol de operador de plataforma (IDN-D16)
pnpm ops:revoke-operator | ops:deactivate-account | ops:unlock-account --email <correo> --reason "<motivo>" [--local]   # retira el rol, desactiva la cuenta o la desbloquea (IDN-D20)
pnpm ai:guardrail:verify   # compara el Guardrail de OpenRouter con cores/ai/guardrail.json (manual, clave de gestión; AI-D7)
pnpm ai:smoke [--record]   # una llamada real por perfil de IA con textos sintéticos (manual, solo con autorización; AI-D7)
pnpm ai:stale-calls [--local]   # reservas de IA que siguen en vuelo más de una hora, en MEZQ_AI_OPS_DATABASE_URL o, con --local, en el stack local (AI-D4)
pnpm knowledge:benchmark --fake | --live   # recall de embeddings, preguntas en español contra pasajes en inglés (en vivo, con --live y una clave de medición, solo con autorización; KNW-D6)
pnpm knowledge:measure     # búsqueda combinada organización + corpus con ~300 000 fragmentos sintéticos en el stack local: planes y p95 (manual; KNW-D5)
pnpm evals --fake | --replay <report.json>   # arnés de evaluaciones de E4 sobre el stack local, sin llamadas reales (EVL-D10)
pnpm build           # incluye la web: prerender de /es y /en y SPA de /app en apps/web/dist
pnpm test:dist       # tras el build: la portada no carga código de /app y no hay secretos en el bundle
pnpm start           # sirve el build (web + API) en http://localhost:3000
pnpm check           # lint + typecheck + test + guardians + db:types:check + test:db + build + test:dist
pnpm test:image      # construye la imagen de producción y comprueba que arranca, sirve y se detiene (necesita pnpm db:start)
pnpm test:e2e        # Playwright contra el build y el stack local (necesita pnpm build y pnpm db:start)
```

`pnpm test:e2e` arranca el servidor del build en el puerto 3000 contra el stack local y recorre E1 a E5 (acceso y organizaciones, documentos, expedientes, evaluación, revisión y firma) y el cambio de cuenta en el Chromium headless que Playwright descarga en su caché (`pnpm exec playwright install chromium` la primera vez). Con `MEZQ_E2E_SCREENSHOTS=<carpeta>` guarda capturas de las pantallas principales en español e inglés, claro y oscuro.

Tras cambiar un perfil de IA (`apps/server/src/cores/ai/profiles.ts`), una base local que ya lo tenía registrado rechaza sus llamadas con `profile_mismatch`: hace falta `pnpm db:reset` (AI-D1).

`supabase stop` para el stack local; los datos se conservan hasta el siguiente `pnpm db:reset`.

## Despliegue

Railway (UE) con los servicios `app` y `clamav`, y Supabase en Frankfurt. Las imágenes están en `Dockerfile` e `infra/clamav/`; el procedimiento, las variables, las migraciones y la parada ordenada, en [docs/guides/deploy.md](docs/guides/deploy.md). La CI (`.github/workflows/ci.yml`) ejecuta `pnpm check`, `pnpm test:image` y `pnpm test:e2e` contra un Supabase local.

## Propietarios y guardianes

`owners.json` declara el dueño de cada carpeta, esquema, rol y migración (decisión 0012). Los guardianes de `tools/guardians` leen los imports del árbol sintáctico de TypeScript (alias y paquetes del workspace incluidos), el SQL del código y las migraciones, y fallan ante cualquier cruce de límites o elemento sin dueño. Las excepciones conocidas viven solo en `ratchet.json` y la lista solo puede encoger. `pnpm test:db` ejecuta además el guardián sobre la base viva (`tools/guardians/live.ts`): compara exactamente los privilegios y las políticas de RLS con los `grants` y `policies` que cada propietario declara en `owners.json` (predicados tal como los imprime `pg_get_expr`), y vigila permisos delegables, privilegios por defecto, tablas sin RLS, objetos cuyo propietario no es el rol migrador, esquemas, objetos y roles sin dueño, triggers entre esquemas y funciones `SECURITY DEFINER`.

## Base de datos

- Migraciones SQL en `supabase/migrations`, con nombre `<timestamp>_<owner>__<desc>.sql`. Cada core tiene su esquema.
- El servidor se conecta con el rol `mezq_app` (sin `BYPASSRLS`). Toda consulta de datos de una organización pasa por `withTenant` (`apps/server/src/kernel/tenant.ts`), que fija `app.org_id` y `app.user_id` solo para esa transacción; sin él, las políticas no devuelven filas. Las lecturas del propio usuario antes de elegir organización pasan por `withUser`, que fija solo `app.user_id`. El operador lee con `mezq_operator`, que solo tiene grants por columna sobre los metadatos de las organizaciones y el nombre, el correo y el estado de cuenta de los usuarios, sin permisos sobre datos de clientes; sus comandos corren con `mezq_app` en el ámbito de la organización que cambian ([ORG-D8](docs/decisions/organizations.md)).
- `scripts/db.mjs` y los tests de base de datos solo aceptan el stack local: sus variables llevan el prefijo `MEZQ_LOCAL_` y cualquier URL que no apunte a 127.0.0.1/localhost/::1 en los puertos 54322 o 54329 aborta antes de conectar. Las contraseñas locales de los roles son valores fijos de desarrollo (ver `.env.example`); `pnpm db:start` y `pnpm db:reset` las aplican por stdin, nunca como argumento.
- El pooler local (Supavisor, modo transacción) escucha en el puerto 54329 y los tests de aislamiento se ejecutan también a través de él.
- La sesión es opaca y de Mezq (cookie `__Host-mezq_sid`); Supabase Auth solo verifica la contraseña, el TOTP y los enlaces de recuperación (decisión 0013, [decisiones de `identity`](docs/decisions/identity.md)). Los tests de `identity` y `organizations` usan el Auth y el Mailpit del stack local.
- La cola de trabajos del kernel (`kernel.jobs`) solo guarda identificadores y códigos de error, nunca contenido.

## Estructura

- `apps/server`: servicio Node (Hono sobre `@hono/node-server`). Sirve la API en `/api/*` y, en el mismo origen, el build de la web: HTML prerenderizado para `/es` y `/en`, la SPA para `/app/*` y `/` redirigido por `Accept-Language`. Las cabeceras de seguridad (CSP con hashes de los scripts en línea, HSTS y demás) están en `apps/server/src/http/security.ts`.
- `apps/web`: frontend con React Router en modo framework (`ssr: false` + prerender, decisión 0007), Tailwind 4 y componentes shadcn (Base UI). El sistema de diseño está en [DESIGN.md](DESIGN.md); los textos, en catálogos ES/EN tipados (`apps/web/src/i18n`).
- `packages/contracts`: tipos compartidos entre web y servidor.

## Notas de toolchain

- El servidor ejecuta TypeScript directamente con el type stripping de Node 24, sin paso de compilación: su «build» es el typecheck (`pnpm typecheck`), y `pnpm build` solo construye la web. Por eso `tsconfig.base.json` exige `erasableSyntaxOnly` (nada de `enum`, `namespace` ni parameter properties) e imports relativos con extensión `.ts`.
- TypeScript está fijado en 6.0.3 y no en 7.x: typescript-eslint 8.76 declara `typescript >=4.8.4 <6.1.0`. Revisar cuando typescript-eslint admita TypeScript 7.
- Node 24 está en LTS de mantenimiento hasta 04-2028. Mejora pendiente: pasar a Node 26 (LTS activo) cuando esté instalado en el equipo del propietario, actualizando `engines`, `.nvmrc` y la imagen Docker a la vez.
