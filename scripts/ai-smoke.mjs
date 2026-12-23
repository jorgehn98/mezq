// Live check of the AI gateway against OpenRouter's EU API (stage E2, risk 1): first, that the
// generation's endpoint accepts the strict JSON schema evaluations send (AI-D2: its metadata does not
// list structured_outputs); then that `dimensions` reaches the embeddings provider (1024-long vectors).
// Of both, that the routing fields are accepted and that the answer's route (provider, model, region) can be verified through /generation.
//
//   OPENROUTER_API_KEY=… pnpm ai:smoke [--record]
//
// Manual, never in CI, and only with the owner's authorization: it spends real credit (some
// 0.19 USD at most: the generation's 16 384 output tokens alone are 0.18; a short answer, far less) and sends nothing but the synthetic texts below. It runs on the local stack
// (pnpm db:start) as mezq_app, in the platform scope, after setting the local platform budget to
// 0.30 USD, which covers the reservation of both calls. With --record, and only when every profile passes, it rewrites the fake's fixture with
// each profile's live answer and generation record, reduced to the fields of fixture.ts (vectors emptied).
// Prints identifiers, routes and costs only. Exit codes: 0 every profile passed, 1 one failed, 2 usage.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { AiError, createAi, PROFILES, setMonthlyBudget } from '../apps/server/src/cores/ai/index.ts';
import { OUTPUT_FORMAT, parseEvaluationOutput } from '../apps/server/src/cores/evaluations/output.ts';
import { createPool, schemaDb } from '../apps/server/src/kernel/db.ts';
import { fixtureEntry } from '../apps/server/src/cores/ai/testing/fixture.ts';
import { localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

const FIXTURE = new URL('../apps/server/src/cores/ai/testing/openrouter-fixture.json', import.meta.url);
const TEXT = 'Synthetic smoke test: a temperature excursion of 2 °C during 30 minutes in a cold room.';

function fail(message) {
  console.error(`ai-smoke: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { record: { type: 'boolean' } } }));
} catch {
  fail('usage: pnpm ai:smoke [--record]');
}
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) fail('set OPENROUTER_API_KEY (live call: only with the owner\'s authorization)');

// The answers of the profile being checked, kept for --record: its inference answer and the last
// generation record found for it. Bodies of synthetic requests only.
let current = {};
const recorded = {};
async function recordingFetch(input, init) {
  const response = await fetch(input, init);
  if (response.status === 200) {
    const body = await response.clone().json().catch(() => undefined);
    if (new URL(input).pathname === '/api/v1/generation') current.generation = body;
    else current.answer = body;
  }
  return response;
}

const pool = createPool(localUrls().app);
const db = schemaDb(pool, 'ai');
const ai = createAi({ pool, apiKey, fetch: recordingFetch });
let failed = false;

async function row(callId) {
  return db
    .selectFrom('calls')
    .select(['status', 'error_code', 'provider', 'model', 'data_region', 'cost_micro_usd', 'prompt_tokens', 'completion_tokens'])
    .where('id', '=', callId)
    .executeTakeFirst();
}

async function check(profileId, run) {
  current = {};
  try {
    const { callId, detail } = await run();
    recorded[profileId] = fixtureEntry(current.answer, current.generation);
    console.log(`${profileId} ok call=${callId} ${detail} ${JSON.stringify(await row(callId))}`);
  } catch (error) {
    failed = true;
    if (!(error instanceof AiError)) throw error;
    console.log(`${profileId} ${error.code} call=${error.callId ?? '-'} ${error.callId ? JSON.stringify(await row(error.callId)) : ''}`);
  }
}

try {
  await db.transaction().execute((trx) =>
    setMonthlyBudget(trx, {
      organizationId: null,
      monthlyLimitMicroUsd: 300_000,
      actor: { userId: null, name: 'ai:smoke', email: null, role: 'system' },
      reason: 'pnpm ai:smoke on the local stack',
    }),
  );
  // The generation first: without its schema accepted no evaluation works.
  for (const profile of Object.values(PROFILES).sort((a, b) => Number(a.kind === 'embedding') - Number(b.kind === 'embedding'))) {
    if (profile.kind === 'embedding') {
      await check(profile.id, async () => {
        const result = await ai.embed({ organizationId: null, profile: profile.id, purpose: 'document', texts: [TEXT, TEXT.toUpperCase()], consumer: 'ops.smoke' });
        return { callId: result.callId, detail: `vectors=${result.vectors.length}x${result.vectors[0]?.length}` };
      });
    } else {
      await check(profile.id, async () => {
        const result = await ai.complete({
          organizationId: null,
          profile: profile.id,
          consumer: 'ops.smoke',
          promptVersion: 'smoke-1',
          messages: [
            { role: 'system', content: 'Answer only with the JSON object requested.' },
            {
              role: 'user',
              content: `${TEXT}\nAnswer in English (language "en") that there is nothing to assess: every status insufficient_evidence, every other value null, every list of claims empty, and one question asking whether this is a temperature excursion.`,
            },
          ],
          output: OUTPUT_FORMAT,
          parse: (value) => parseEvaluationOutput(value, 'en'),
        });
        return { callId: result.callId, detail: `schema=${OUTPUT_FORMAT.name} questions=${result.value.questions.length}` };
      });
    }
  }
  if (options.record && failed) console.log('not recorded: a profile failed');
  if (options.record && !failed) {
    const fixture = {
      $comment:
        "OpenRouter's answers per profile, which the fake (fake-openrouter.ts) copies and fills in. `pnpm ai:smoke --record` replaces this file with the live answers to its synthetic requests, keeping only the fields of fixture.ts and emptying the vectors, and only when every profile passes.",
      source: `recorded live by pnpm ai:smoke on ${new Date().toISOString().slice(0, 10)}`,
      profiles: recorded,
    };
    writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log('fixture recorded');
  }
} catch (error) {
  failed = true;
  console.error(`ai-smoke: failed${error?.code ? ` (code ${error.code})` : ''}`);
} finally {
  await pool.end();
}
process.exit(failed ? 1 : 0);