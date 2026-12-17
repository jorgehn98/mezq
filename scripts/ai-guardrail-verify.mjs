// Compares the OpenRouter Guardrail of the deployment with apps/server/src/cores/ai/guardrail.json
// (decision 0006, AI-D7) and checks that the deployment's API key is assigned to it.
//
//   OPENROUTER_MANAGEMENT_KEY=… MEZQ_OPENROUTER_GUARDRAIL_ID=… MEZQ_OPENROUTER_KEY_HASH=… pnpm ai:guardrail:verify
//
// Manual and outside CI: the owner runs it with a management key, which never goes to the server.
// It reads the Guardrail through the management API (no prompt or customer data travels) and prints
// field names only. Exit codes: 0 matches, 1 drift, 2 usage or connection error.
import { guardrailDrift, keyAssigned, loadGuardrailSpec } from '../apps/server/src/cores/ai/guardrail.ts';

// Management endpoints live on the main domain; they carry configuration, never prompts.
const MANAGEMENT_URL = 'https://openrouter.ai/api/v1';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// OpenRouter identifies a key by its hash (the key_hash of an assignment): unlike its name, it never changes.
const KEY_HASH = /^[0-9a-f]{64}$/;

function fail(message) {
  console.error(`ai-guardrail-verify: ${message}`);
  process.exit(2);
}

const { OPENROUTER_MANAGEMENT_KEY: key, MEZQ_OPENROUTER_GUARDRAIL_ID: id, MEZQ_OPENROUTER_KEY_HASH: keyHash } = process.env;
if (!key || !id || !keyHash) fail('set OPENROUTER_MANAGEMENT_KEY, MEZQ_OPENROUTER_GUARDRAIL_ID and MEZQ_OPENROUTER_KEY_HASH');
if (!ID.test(id)) fail('MEZQ_OPENROUTER_GUARDRAIL_ID must be the Guardrail UUID');
if (!KEY_HASH.test(keyHash)) fail('MEZQ_OPENROUTER_KEY_HASH must be the key hash (64 hex characters)');

async function get(path) {
  const response = await fetch(`${MANAGEMENT_URL}${path}`, {
    headers: { authorization: `Bearer ${key}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200) throw new Error(`http_${response.status}`);
  return response.json();
}

try {
  const guardrail = await get(`/guardrails/${id}`);
  const drift = guardrailDrift(loadGuardrailSpec(), guardrail?.data ?? {});
  if (!(await keyAssigned(keyHash, (offset) => get(`/guardrails/${id}/assignments/keys?offset=${offset}&limit=100`)))) {
    drift.push('key_not_assigned');
  }
  if (drift.length > 0) {
    console.log(`guardrail drift: ${drift.join(', ')}`);
    process.exit(1);
  }
  console.log('guardrail ok');
} catch (error) {
  // Our own codes only: an answer body could echo configuration.
  fail(/^http_\d+$/.test(error?.message ?? '') ? `failed (${error.message})` : 'failed (connection)');
}