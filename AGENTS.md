# Mezq — repository instructions

## Product

Mezq is a multi-tenant decision-support SaaS for EU pharmaceutical QA. It reviews already drafted deviations, investigations and proposed CAPA. It never closes a deviation, releases a batch or replaces human QA responsibility. Product context and every technical decision live in [docs/decisions/](docs/decisions/README.md); read the relevant decision before changing its area.

## Commands

Install with `pnpm install --frozen-lockfile` (Node 24.x, pnpm 10.33.0).

- `pnpm dev`: server on port 3000 (`PORT` overrides it).
- `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`.
- `pnpm db:start` (idempotent, keeps data) and `pnpm db:reset` (rebuilds only the local database) manage the local Supabase stack; `pnpm test:db` and `pnpm db:types:check` need it running.
- `pnpm db:types` regenerates the committed per-schema Kysely types after a migration.
- `pnpm check`: lint, typecheck, unit tests, type drift, database tests and build. It must pass before a PR is marked Ready.

Pin dependency versions exactly. Do not add dependencies without the owner's approval.

## Code

- Workspace: `apps/server` (Hono on `@hono/node-server`), `apps/web`, `packages/contracts`.
- The server runs TypeScript through Node type stripping: only erasable syntax, relative imports with the `.ts` extension.
- Organize by domain (`kernel`, `cores/<core>`, `http` composition). Do not create empty folders.

## Security

- The server connects as `mezq_app` (no BYPASSRLS). Every query on organization data runs inside `withTenant`; never call `set_config` with `is_local = false`: through the transaction pooler a session-level value reaches other clients.
- Migrations never grant access on Mezq schemas to `anon` or `authenticated`; the Data API exposes no Mezq schema.
- Job rows and error codes hold identifiers only.

- Real customer data exists only in production. Development and tests use synthetic data.
- Secrets live only on the server and in the environment; never commit them. `.env.example` lists names with example values.
- Never log customer content: documents, prompts, model outputs or personal data. Log identifiers only.

## Workflow

- Active work lives in `work/<name>/` (PRD and plan) and execution in `worktrees/<branch>`; both stay untracked.
- Conventional commits, without AI signatures or `Co-Authored-By` lines.
