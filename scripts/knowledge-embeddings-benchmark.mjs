// The embeddings benchmark of KNW-D6: recall of Spanish questions against English passages for each
// candidate model, through OpenRouter's EU API with the gateway's routing (decision 0006, AI-D2:
// the EU base URL, the provider pinned, no fallbacks, zero data retention, no data collection, every
// parameter honoured) and the route of every answer checked through /generation.
//
//   OPENROUTER_API_KEY=<measurement key> pnpm knowledge:benchmark --live [--candidates titan,cohere,openai,mistral]
//   pnpm knowledge:benchmark --fake
//
// Manual, never in CI, and live only with the owner's authorization and an explicit --live: it spends
// real credit (well under one cent per candidate) and sends nothing but the synthetic texts of
// apps/server/src/cores/knowledge/benchmark/dataset.ts. It needs no database and records nothing
// in ai.calls: these candidates are not profiles of the deployment. The key is a measurement key: the
// deployment's key is bound to a Guardrail that admits only the profiles' models (AI-D7), so these
// candidates need one of their own, with ZDR and the EU region, that never goes to the server.
// --fake runs the same steps against the fake OpenRouter of the tests, each candidate answered by its
// own provider, whose vectors mean nothing: it checks the plumbing.
// Prints per candidate the route seen, recall@1, recall@10, MRR and cost. Exit codes: 0 every
// candidate ran with a verified route, 1 one did not, 2 usage.
//
// Endpoints and provider names other than Titan's are the stage E2 verification's list of EU ZDR
// embeddings (docs/decisions/knowledge.md, KNW-D6) and must be confirmed on openrouter.ai before a
// live run; a candidate whose route cannot be verified is reported as such, never scored as good.
import { parseArgs } from 'node:util';
import { openRouterClient, routeProblem, routing } from '../apps/server/src/cores/ai/openrouter.ts';
import { fakeOpenRouter } from '../apps/server/src/cores/ai/testing/fake-openrouter.ts';
import { PASSAGES, QUERIES } from '../apps/server/src/cores/knowledge/benchmark/dataset.ts';
import { score } from '../apps/server/src/cores/knowledge/benchmark/metrics.ts';

const DIMENSIONS = 1024;
const BATCH = 64;
const base = { kind: 'embedding', maxPrice: { prompt: 1_000_000, completion: 0 }, timeoutMs: 60_000 };
const CANDIDATES = {
  titan: {
    ...base,
    id: 'bench-titan-embed-text-v2',
    model: 'amazon/titan-embed-text-v2',
    endpoint: 'amazon-bedrock/eu-west-1',
    acceptedProviders: ['Amazon Bedrock'],
    acceptedModels: ['amazon/titan-embed-text-v2'],
    dimensions: DIMENSIONS,
    inputTypes: null,
  },
  cohere: {
    ...base,
    id: 'bench-cohere-embed-v4',
    model: 'cohere/embed-v4',
    endpoint: 'cohere',
    acceptedProviders: ['Cohere'],
    acceptedModels: ['cohere/embed-v4', 'cohere/embed-v4.0'],
    dimensions: DIMENSIONS,
    inputTypes: { document: 'search_document', query: 'search_query' },
  },
  openai: {
    ...base,
    id: 'bench-openai-text-embedding-3-large',
    model: 'openai/text-embedding-3-large',
    endpoint: 'azure',
    acceptedProviders: ['Azure'],
    acceptedModels: ['openai/text-embedding-3-large'],
    dimensions: DIMENSIONS,
    inputTypes: null,
  },
  // 1024 dimensions natively: no `dimensions` sent, which require_parameters would refuse.
  mistral: {
    ...base,
    id: 'bench-mistral-embed',
    model: 'mistralai/mistral-embed-2312',
    endpoint: 'mistral',
    acceptedProviders: ['Mistral'],
    acceptedModels: ['mistralai/mistral-embed-2312'],
    dimensions: null,
    inputTypes: null,
  },
};

function usage(message) {
  console.error(`knowledge-benchmark: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { fake: { type: 'boolean' }, live: { type: 'boolean' }, candidates: { type: 'string' } } }));
} catch {
  usage('usage: pnpm knowledge:benchmark --live | --fake [--candidates titan,cohere,openai,mistral]');
}
if (options.fake && options.live) usage('--live and --fake exclude each other');
const names = (options.candidates ?? Object.keys(CANDIDATES).join(',')).split(',').map((n) => n.trim());
const unknown = names.filter((n) => !(n in CANDIDATES));
if (unknown.length > 0) usage(`unknown candidates: ${unknown.join(', ')}`);
const apiKey = options.fake ? 'sk-or-fake' : process.env.OPENROUTER_API_KEY;
if (!options.fake && (!options.live || !apiKey)) usage("live calls need --live and OPENROUTER_API_KEY, a measurement key (only with the owner's authorization); or pass --fake");

const fake = options.fake ? fakeOpenRouter({ embeddingRecords: true }) : undefined;
const client = openRouterClient({
  apiKey,
  fetch: fake ? fake.fetch : (input, init) => fetch(input, init),
  lookupAttempts: 5,
  lookupDelayMs: 500,
  lookupTimeoutMs: 10_000,
});
// Metadata from outside: printed only when it looks like a name.
const printable = (value) => (typeof value === 'string' && /^[\w .()/-]{1,60}$/.test(value) ? value : 'unrecognized');

/** Embeds `texts` with `candidate` for `purpose`, batch by batch; the vectors, the routes seen and the cost. */
async function embed(candidate, texts, purpose) {
  const vectors = [];
  const routes = [];
  let cost = 0;
  for (let i = 0; i < texts.length; i += BATCH) {
    const input = texts.slice(i, i + BATCH);
    const body = JSON.stringify({
      model: candidate.model,
      input,
      ...(candidate.dimensions === null ? {} : { dimensions: candidate.dimensions }),
      ...(candidate.inputTypes === null ? {} : { input_type: candidate.inputTypes[purpose] }),
      provider: routing(candidate),
    });
    // The fake answers each candidate from its own provider, as the live route should.
    fake?.next({ provider: candidate.acceptedProviders[0] });
    const outcome = await client.send('embeddings', body, candidate.timeoutMs);
    if (outcome.kind !== 'answered') throw new Error(`${outcome.kind}: ${outcome.code}`);
    const generation = await client.generation(outcome.id, 'embeddings');
    routes.push({ problem: routeProblem(candidate, outcome.model, generation), provider: printable(generation?.provider), region: printable(generation?.region) });
    const data = Array.isArray(outcome.body.data) ? [...outcome.body.data].sort((a, b) => a.index - b.index) : [];
    if (data.length !== input.length || data.some((d) => !Array.isArray(d.embedding) || d.embedding.length !== DIMENSIONS)) throw new Error(`answer without ${input.length} vectors of ${DIMENSIONS}`);
    vectors.push(...data.map((d) => d.embedding));
    const spent = Number(outcome.body.usage?.cost ?? generation?.totalCost ?? 0);
    if (Number.isFinite(spent)) cost += spent;
  }
  return { vectors, routes, cost };
}

let failed = false;
console.log(`${PASSAGES.length} English passages, ${QUERIES.length} Spanish questions${options.fake ? ' (fake OpenRouter: the scores mean nothing)' : ''}`);
for (const name of names) {
  const candidate = CANDIDATES[name];
  try {
    const documents = await embed(candidate, PASSAGES.map((p) => p.text), 'document');
    const questions = await embed(candidate, QUERIES.map((q) => q.text), 'query');
    const passages = new Map(PASSAGES.map((p, i) => [p.id, documents.vectors[i]]));
    const scores = score(passages, QUERIES.map((q, i) => ({ vector: questions.vectors[i], answer: q.answer })));
    const routes = [...documents.routes, ...questions.routes];
    const problem = routes.find((r) => r.problem !== null)?.problem ?? null;
    if (problem !== null) failed = true;
    const route = problem === null ? 'verified' : `NOT VERIFIED (${problem})`;
    const seen = [...new Set(routes.map((r) => `${r.provider}/${r.region}`))].join(', ');
    console.log(
      `${name} ${candidate.model}: route ${route} [${seen}] recall@1=${scores.recallAt1.toFixed(3)} recall@10=${scores.recallAt10.toFixed(3)} mrr=${scores.mrr.toFixed(3)} cost=$${(documents.cost + questions.cost).toFixed(6)}`,
    );
  } catch (error) {
    failed = true;
    console.log(`${name} ${candidate.model}: failed (${error instanceof Error ? error.message : 'error'})`);
  }
}
process.exit(failed ? 1 : 0);