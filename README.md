# Mezq

> [!WARNING]
> **Pre-release prototype. Not deployed, not validated, and never run against a real AI model.**
> It has no users and holds no customer data. Do not use it for real quality decisions.

Mezq is a decision-support tool for pharmaceutical quality assurance in the EU. When something goes wrong in manufacturing, QA documents it as a *deviation*, investigates it and proposes corrective and preventive actions (CAPA). Mezq reads a record that people have already written and points at what is missing, what contradicts itself and what has no evidence behind it. It does not write the record, close the deviation or release a batch: a person reviews each finding, decides and signs.

The interface is in Spanish and English. The code and this file are in English; the decision records in [`docs/`](docs/decisions/README.md) are in Spanish.

## What is worth looking at

**Every model quote is checked against its source.** The model must back its claims with literal quotes from numbered passages. Code, not another model, then looks for each quote in the exact text that was sent. A claim left without a matching quote is kept but downgraded to "insufficient evidence", and the reviewer sees it that way. The check is strict where it matters: `5 mPa` does not match `5 MPa`, and "sterile" does not match inside "non-sterile". It proves that the text exists, not that it supports the claim, which is for the reviewer to judge. → [`verify.ts`](apps/server/src/cores/evaluations/verify.ts), [EVL-D5](docs/decisions/evaluations.md)

**The evaluation harness has 30 synthetic cases.** They cover critical gaps, contradictions, missing evidence, clean packages that must not raise alarms, prompt injection inside a document and a document too long to fit. Scoring is structural, without a model as judge. No live run exists yet: the [committed report](apps/server/src/cores/evaluations/evals/reference/golden-v1-fake-reference.md) comes from answers written by hand, some of them wrong on purpose. Its figures test the harness and say nothing about the quality of any model. → [`evals/`](apps/server/src/cores/evaluations/evals), [EVL-D10](docs/decisions/evaluations.md)

**The audit log is a hash chain.** Each event carries the SHA-256 of its content and of the previous event, per organization. The database rejects updates and deletes, and `pnpm audit:verify` walks each chain and reports the first broken event. The limit: someone with owner access to the database could rebuild a whole chain, because the external anchor that would expose it is designed but not built. → [`chain.ts`](apps/server/src/cores/audit/chain.ts), [`audit.md`](docs/decisions/audit.md)

**Organizations are separated in the database.** The server connects with a role that cannot bypass row level security, and the organization is set per transaction. A query on cases, documents, evaluations or reviews that forgets it returns no rows. Five tables stay outside row level security (accounts, sessions, login counters, invitations and the job queue), each with its reason in [`ratchet.json`](ratchet.json); there, the code does the filtering. A test compares every grant and policy of the live database with the ones declared in [`owners.json`](owners.json) and fails on any difference, in either direction. → [`tenant.ts`](apps/server/src/kernel/tenant.ts), [`tools/guardians`](tools/guardians)

Also in the repository: electronic signatures that ask for the password and a one-time code again and are bound to the hash of the signed record, uploads that are inspected in a separate process and scanned with ClamAV, and a PDF writer without dependencies that produces the same bytes for the same report.

## What it is not

- **Not validated and not compliant.** The design takes requirements from EU GMP Annex 11 and 21 CFR Part 11 as input. Nobody has validated it, and nothing here claims compliance with GxP, Annex 11 or Part 11.
- **Not measured.** The AI path is built and tested against a fake provider. How well a real model does this job is unknown.
- **Not finished.** Legal texts, the regulatory corpus, the public site and operations are pending. Signature and report wording has had no legal review.

## How it is built

| Part | What it uses |
|---|---|
| [`apps/server`](apps/server) | Node 24 running TypeScript directly, Hono, Kysely |
| [`apps/web`](apps/web) | React 19, React Router (prerendered public pages, SPA for the app), Tailwind 4 |
| [`packages/contracts`](packages/contracts) | Types and Zod schemas shared by both |
| [`supabase/migrations`](supabase/migrations) | Postgres with row level security and pgvector, in plain SQL |
| [`infra/clamav`](infra/clamav) | The antivirus service |

One developer built it with AI coding agents, and the decision records say what was decided and why. The server is split by domain into cores (`cases`, `evaluations`, `reviews`, `audit`…), each with its own database schema. `pnpm guardians` fails when one core reaches into another's code or tables. Model calls go through OpenRouter's EU endpoint with a fixed model and provider and no fallback.

## Run it locally

You need Linux (files are read in a child process limited with `prlimit`, from util-linux), Node 24, pnpm 10.34, Docker and the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started) (the project is tested with 3.6.0). No account or API key is required.

```sh
git clone https://github.com/jorgehn98/mezq.git
cd mezq
pnpm install --frozen-lockfile
pnpm db:start   # local Supabase in Docker, with the migrations applied
```

`pnpm dev` alone is enough for the public page, at <http://localhost:5173/en>. To sign in, give the server the local stack's settings and start it from the same shell:

```sh
export MEZQ_APP_DATABASE_URL=postgresql://mezq_app:mezq_app_local@127.0.0.1:54322/postgres
export MEZQ_OPERATOR_DATABASE_URL=postgresql://mezq_operator:mezq_operator_local@127.0.0.1:54322/postgres
export MEZQ_MAILPIT_URL=http://127.0.0.1:54324
export SUPABASE_URL=http://127.0.0.1:54321
export SUPABASE_SECRET_KEY=$(supabase status -o env | sed -n 's/^SECRET_KEY="\(.*\)"$/\1/p')
pnpm dev
```

Then, in another terminal, create the first account:

```sh
pnpm ops:grant-operator --email you@example.test --name "Your Name" --locale en
```

The mail to choose a password arrives at the local inbox, <http://127.0.0.1:54324>. The first sign-in, at <http://localhost:5173/app>, sends another one to set up an authenticator app. That account runs the platform: it creates organizations and invites their administrators, and cannot read their records.

Uploading documents also needs ClamAV, and AI evaluations need an OpenRouter key. [`.env.example`](.env.example) lists every setting. `supabase stop` stops the local stack and keeps its data.

## Test it

```sh
pnpm test         # unit tests; no Docker needed
pnpm guardians    # boundaries between cores
pnpm check        # everything: lint, types, unit and database tests, guardians and build
pnpm evals --fake # the 30-case harness, with the scripted answers
```

`pnpm check` and `pnpm evals` need `pnpm db:start` first. The end-to-end suite walks the whole flow in a browser, from the first account to the two signatures and the PDF report, with a fake AI provider:

```sh
pnpm exec playwright install chromium
pnpm build && pnpm test:e2e
```

## More

- [Decision records](docs/decisions/README.md) and [development guide](docs/guides/desarrollo.md), in Spanish
- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [Design system](DESIGN.md)

## License

[AGPL-3.0](LICENSE) © 2026 Jorge Hernández. Third-party material and its licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
