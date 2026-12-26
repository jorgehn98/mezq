# Mezq — repository instructions

## Product

Mezq is a prototype (not deployed, not validated) of a multi-tenant decision-support SaaS for EU pharmaceutical QA. It reviews already drafted deviations, investigations and proposed CAPA. It never closes a deviation, releases a batch or replaces human QA responsibility. Product context and every technical decision live in [docs/decisions/](docs/decisions/README.md); read the relevant decision before changing its area.

## Commands

Install with `pnpm install --frozen-lockfile` (Node 24.x, pnpm 10.34.10). `README.md` is the public presentation, in English; [docs/guides/desarrollo.md](docs/guides/desarrollo.md) is the full command and environment guide, in Spanish.

- `pnpm dev`: web (Vite) on http://localhost:5173 with `/api` forwarded to the server on port 3000 (`PORT` moves both).
- `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`.
- `pnpm start`: serves the build (web and API, one origin) on port 3000; `pnpm test:dist` checks that build (no /app code on the public pages, no secrets).
- `pnpm db:start` (idempotent, keeps data) and `pnpm db:reset` (rebuilds only the local database) manage the local Supabase stack; `pnpm test:db` and `pnpm db:types:check` need it running.
- `pnpm db:types` regenerates the committed per-schema Kysely types after a migration.
- `pnpm guardians`: the boundary checks described below.
- `pnpm audit:verify --stream <org id|platform> | --all`: verifies the audit hash chains and prints the database it read and the first broken event (`docs/decisions/audit.md`, AUD-D7). It needs a role that bypasses RLS: `MEZQ_AUDIT_VERIFY_DATABASE_URL`, or the local stack with `--local`. `pnpm ai:stale-calls` works the same way (`MEZQ_AI_OPS_DATABASE_URL` or `--local`).
- `pnpm signatures:verify --org <org id> | --all`: verifies every signed QA review whole and against the audit event of each signature and return (`docs/decisions/reviews.md`, REV-D8), with the same connection. Run it beside `audit:verify`.
- `pnpm evals --fake` or `--replay <report.json>`: the E4 evals harness on the local stack (`docs/decisions/evaluations.md`, EVL-D10); `pnpm evals --fake --write-reference` alone replaces the committed reference; `--live` belongs to T25.
- `pnpm test:image` builds the production image and checks that it starts, serves and stops; `pnpm test:e2e` runs Playwright on the build. Both need the local stack; run the first after changing `Dockerfile`, `.dockerignore`, dependencies or `main.ts`.
- `pnpm check`: lint, typecheck, unit tests, guardians, type drift, database tests, build and the build checks. It must pass before a PR is marked Ready.

Pin dependency versions exactly. Do not add dependencies without the owner's approval.

## Deploy and CI

- Railway services `app` (`Dockerfile`, `railway.json`) and `clamav` (`infra/clamav/`); read [docs/guides/deploy.md](docs/guides/deploy.md) before changing them. Railway no longer reads the `railway.json` files of a new service: they record the values set in its panel, which the guide lists and which rule, so change all three. Deploys are manual, after CI is green on `main` and the migrations are applied. Base images and GitHub Actions are pinned by digest or SHA; update the pin and its version comment together.
- Migrations are an explicit `supabase db push` before deploying, never applied at app start.
- `.github/workflows/ci.yml` runs `pnpm check`, `pnpm test:image` and `pnpm test:e2e` in one job without secrets; do not add jobs or triggers without the owner's approval.

## Code

- Workspace: `apps/server` (Hono on `@hono/node-server`), `apps/web`, `packages/contracts`.
- The server runs TypeScript through Node type stripping: only erasable syntax, relative imports with the `.ts` extension.
- `apps/web`: React Router framework mode with `ssr: false`; `/es` and `/en` are prerendered, `/app` is a SPA. Read [DESIGN.md](DESIGN.md) before any UI change: tokens, components and copy rules live there. UI text goes in the typed catalogs (`apps/web/src/i18n`), never in components.
- Security headers live only in `apps/server/src/http/security.ts`. The CSP allows inline scripts by hash, computed from the built HTML; never add `'unsafe-inline'` for scripts.
- Organize by domain (`kernel`, `cores/<core>`, `http` composition). Do not create empty folders.

## Boundaries

- `owners.json` is the only record of who owns what (decision 0012): the platform owners `kernel` and `contracts`, the composition owners `http` and `web`, and each core with its level, paths, schemas and roles. Register a core there when it is born.
- `pnpm guardians` (`tools/guardians`) fails when code the image ships imports test support (a `testing` folder, a `testing.ts` or `*-testing.ts` module, a test file or a `testOnly` path of `owners.json`), when code imports an upper core, a sibling or the composition layer, when platform code imports anything above it, on any cycle between owners, on an internal import that does not resolve (the module of a child process or worker, named as `new URL('./task.ts', import.meta.url)`, `import.meta.resolve` or `join(import.meta.dirname, …)`, counts as an import), when an owner touches another owner's schema (SQL, generated types or schema-bound client), when a migration touches or moves objects into another owner's schema, grants a role it does not own, or grants anything to `anon`/`authenticated`/`public`, and when a file has no owner or a map entry matches nothing. It reads what a query is given (`sql`, `.query()`, the builder's table methods; `.from()` only on a query begun in the same chain or in a `const` of the file) and, in any other string, a statement that begins it or follows `;`, a parenthesis or a word such as `as` or `begin`: `select … from`, `insert into`, `update … set`, `delete from`, `merge into`, `with … as (`, `call`, `perform`, `truncate`, `lock`, `alter table`, `drop table`, `grant` and `revoke`. The file's own constants are put in place; it does not see other statements, nor SQL or a module path put together at runtime, from values of another file or from object properties.
- Only `apps/server/src/kernel/tenant.ts` (`tenantScope` in `owners.json`) and its own tests may name the tenant context (`set_config`, `SET [SESSION|LOCAL] app.`, `app.org_id`, `app.user_id`); the guardians fail anywhere else. Other code takes `TENANT_PREDICATE` from that module and runs inside `withUser` or `withTenant`.
- Migrations are named `<timestamp>_<owner>__<description>.sql` and use schema-qualified names. A new one's timestamp must sort after the last one in the folder, which is ahead of the real date: take the next one, not today's.
- `pnpm test:db` also runs the live guardian (`tools/guardians/live.ts`) on the local database as the migrator (`migrator` in `owners.json`), which sees SQL built at runtime too. Each owner declares in `owners.json` every privilege `mezq_app` and `mezq_operator` hold on its schemas (`grants`: role → object → privileges; objects are `schema x`, `x.table`, `x.table.column` or `x.fn(args)`), and the guardian fails on any grant that differs, in either direction, including PUBLIC's default EXECUTE on functions (revoke it in the migration). Owners also declare every row level security policy of their tables (`policies`: table → name → command, roles, permissive, and `using`/`check` exactly as `pg_get_expr` prints them; copy them from the database, never reformat), and the guardian fails on any policy undeclared, different or missing, so a policy change always shows in the `owners.json` diff. It also fails on any privilege granted `WITH GRANT OPTION`, default privileges reaching anyone, a table without RLS that `mezq_app` can use (in whole or by column) or that has `organization_id`, a view without `security_invoker` or a materialized view that a `mezq_*` role can use (both read past RLS), an object of a declared schema not owned by the migrator, a schema, object or `mezq_*` role without an owner, a trigger calling another schema's function, and `SECURITY DEFINER` functions.
- Exceptions live only in `ratchet.json`, each with a reason and a status. A permanent exception is the owner's decision; ask before adding one.

## Security

- The server connects as `mezq_app` (no BYPASSRLS). Every query on organization data runs inside `withTenant(db, orgId, userId, fn)`, and a user's own data before choosing an organization inside `withUser`; never call `set_config` with `is_local = false`: through the transaction pooler a session-level value reaches other clients.
- Migrations never grant access on Mezq schemas to `anon` or `authenticated`; the Data API exposes no Mezq schema.
- Job rows and error codes hold identifiers only.

- Real customer data may exist only in production, and nothing is deployed yet. Development and tests use synthetic data.
- Secrets live only on the server and in the environment; never commit them. `.env.example` lists names with example values.
- Never log customer content: documents, prompts, model outputs or personal data. Log identifiers only.

## Workflow

- The repository is public under AGPL-3.0: never commit names of people or companies, business information, personal paths or third-party text without a licence. Record third-party material in `THIRD_PARTY_NOTICES.md`. No text may suggest that Mezq is in service, validated or compliant with GxP, Annex 11 or Part 11.

- Active work lives in `work/<name>/` (PRD and plan) and execution in `worktrees/<branch>`; both stay untracked.
- Conventional commits, without AI signatures or `Co-Authored-By` lines.
