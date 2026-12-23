import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { AiError } from './errors.ts';
import { createAi } from './gateway.ts';
import { PROFILES } from './profiles.ts';
import { abandonDispatched, requestCalls } from './calls.ts';
import { createPseudonymizer, type Restorer } from './pseudonymize.ts';
import { schemaDb } from '../../kernel/db.ts';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { blockedBy } from '../../kernel/testing/db.ts';
import { addOrganization, holdOrganization } from '../organizations/testing.ts';
import type { fakeOpenRouter } from './testing/fake-openrouter.ts';
import { aiPools, budget, callsOf, fakeAi, platformBudget } from './testing/db.ts';

// The AI gateway against the fake OpenRouter and the local Postgres (decision 0006, AI-D2..D5).

// Ten connections: the concurrency test holds ten reservations waiting on one budget row.
const pools = aiPools(10);
afterAll(() => pools.end());

/** Written out on purpose: the base must not follow the constant if someone edits it. */
const EU_BASE = 'https://eu.openrouter.ai/api/v1/';
const EMBED = 'embedding-titan-v2-1024' as const;
const COMPLETE = 'completion-sonnet-5-5-medium' as const;
const GENEROUS = 10_000_000; // 10 USD
const DEFAULT_COST_MICRO = 123; // DEFAULT_COST of the fake, 0.000123 USD

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

// Every request any test sends must have left for the EU base, with the key, refusing redirects,
// under a timeout, with the routing pinned (AI-D2), and every body it got must have been read or
// released.
const fakes: ReturnType<typeof fakeOpenRouter>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) {
    for (const r of fake.received) {
      expect(r.url.startsWith(EU_BASE)).toBe(true);
      expect([r.hadKey, r.redirect, r.hasSignal]).toEqual([true, 'error', true]);
    }
    for (const { body } of fake.inferences()) {
      const profile = Object.values(PROFILES).find((p) => p.model === body?.model);
      expect(profile).toBeDefined();
      expect(body?.provider).toEqual({
        only: [profile?.endpoint],
        allow_fallbacks: false,
        zdr: true,
        data_collection: 'deny',
        require_parameters: true,
        max_price: { prompt: (profile?.maxPrice.prompt ?? 0) / 1e6, completion: (profile?.maxPrice.completion ?? 0) / 1e6 },
      });
    }
    expect(fake.openBodies()).toBe(0);
  }
});

/**
 * A gateway on the fake. Its embeddings have generation records unless `records` is false: the
 * conservative default of the fake, until the live smoke shows how embeddings are verified.
 */
function gateway(options: Parameters<typeof fakeAi>[1] = {}, records = true) {
  const made = fakeAi(pools.app, options, { embeddingRecords: records });
  fakes.push(made.fake);
  return made;
}

async function org(limit = GENEROUS) {
  const id = randomUUID();
  await budget(pools.owner, id, limit);
  return id;
}

const embedOf = (organizationId: string | null, texts = ['Desviación 12: temperatura fuera de rango.']) => ({
  organizationId,
  profile: EMBED,
  purpose: 'document' as const,
  texts,
  consumer: 'documents.index',
});

const completionOf = (
  organizationId: string | null,
  extra: Partial<{ restorer: Pick<Restorer, 'reverse'>; parse: (v: unknown) => unknown; requestId: string; messages: { role: 'system' | 'user'; content: string }[] }> = {},
) => ({
  organizationId,
  profile: COMPLETE,
  consumer: 'evaluations.run',
  promptVersion: 'eval-1',
  messages: extra.messages ?? [
    { role: 'system' as const, content: 'Revisa la desviación.' },
    { role: 'user' as const, content: 'La CAPA propuesta es formar al operario.' },
  ],
  output: { name: 'verdict', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
  parse: extra.parse ?? ((v: unknown) => v),
  ...(extra.restorer ? { restorer: extra.restorer } : {}),
  ...(extra.requestId === undefined ? {} : { requestId: extra.requestId }),
});

async function refusal(promise: Promise<unknown>): Promise<AiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AiError);
  return error as AiError;
}

/** The whole row as JSON text, to look for anything that should not be there. */
async function rowText(id: string): Promise<string> {
  const { rows } = await pools.owner.query<{ row: string }>('select row_to_json(c)::text as row from ai.calls c where id = $1', [id]);
  return rows[0]?.row ?? '';
}

describe('a suspended organization (ORG-D2)', () => {
  it('has nothing sent, not even the attempt that follows a refused one, and works again once it is active', async () => {
    const id = await addOrganization();
    await budget(pools.owner, id, GENEROUS);
    const become = async (status: string) => (await holdOrganization(id, { status })).end();
    const { fake, ai } = gateway();
    await become('suspended');
    expect((await refusal(ai.embed(embedOf(id)))).code).toBe('organization_suspended');
    expect((await refusal(ai.complete(completionOf(id)))).code).toBe('organization_suspended');
    expect(fake.received).toEqual([]);
    expect(await callsOf(pools.owner, id)).toEqual([]);
    await become('active');
    await ai.embed(embedOf(id));
    expect(await callsOf(pools.owner, id)).toHaveLength(1);
  });

  it('waits for a suspension in course before reserving', async () => {
    const id = await addOrganization();
    await budget(pools.owner, id, GENEROUS);
    const { fake, ai } = gateway();
    const held = await holdOrganization(id, { status: 'suspended' });
    const call = refusal(ai.embed(embedOf(id)));
    await blockedBy(held.pid);
    await held.end();
    expect((await call).code).toBe('organization_suspended');
    expect(fake.received).toEqual([]);
  });
});

describe('embed()', () => {
  it('fails closed while embeddings have no generation record, as the docs show them (embd- ids)', async () => {
    const id = await org();
    const { ai, fake } = gateway({}, false);
    const error = await refusal(ai.embed(embedOf(id)));
    expect([error.code, error.message]).toEqual(['rejected_route', 'rejected_route: route_unverified']);
    expect(fake.inferences()).toHaveLength(1);
  });

  it('sends the profile with its dimensions to the EU base and returns one vector per text, in order', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    const result = await ai.embed(embedOf(id, ['uno', 'dos', 'tres']));

    expect(result.vectors).toHaveLength(3);
    expect(result.vectors.every((v) => v.length === 1024)).toBe(true);
    // The fake's vector i starts at (i + 1) / 1e6: the order of the answer is kept.
    expect(result.vectors.map((v) => v[0])).toEqual([1e-6, 2e-6, 3e-6]);
    const [sent] = fake.inferences();
    expect(sent?.url).toBe(`${EU_BASE}embeddings`);
    expect(sent?.body).toMatchObject({ model: 'amazon/titan-embed-text-v2', input: ['uno', 'dos', 'tres'], dimensions: 1024 });
    expect(sent?.body).not.toHaveProperty('input_type');
    // The route is verified against OpenRouter's generation record, on the same base.
    expect(fake.lookups().map((r) => new URL(r.url).pathname)).toEqual(['/api/v1/generation']);
  });

  it('records the attempt with hashes, counts, route and cost, and never the text', async () => {
    const id = await org();
    const marker = `Lote ${randomUUID()} rechazado`;
    const { ai, fake } = gateway();
    const result = await ai.embed(embedOf(id, [marker]));

    const [row] = await callsOf(pools.owner, id);
    expect(row).toMatchObject({
      id: result.callId,
      attempt: 1,
      status: 'succeeded',
      error_code: null,
      cost_micro_usd: String(DEFAULT_COST_MICRO),
      provider: 'Amazon Bedrock',
      model: 'amazon/titan-embed-text-v2',
      data_region: 'europe',
      input_items: 1,
      consumer: 'documents.index',
    });
    const sent = fake.inferences()[0]?.text ?? '';
    expect(row?.input_hash).toBe(sha256(sent));
    expect(row?.input_bytes).toBe(Buffer.byteLength(sent));
    expect(row?.output_hash).toBe(sha256(JSON.stringify(result.vectors)));
    expect(await rowText(result.callId)).not.toContain(marker);
  });

  it.each([
    ['provider', { provider: 'Google' }, 'provider_not_accepted'],
    ['model', { model: 'amazon/titan-embed-text-v1' }, 'model_not_accepted'],
    ['region', { region: 'global' }, 'region_not_accepted'],
    ['unverifiable route', { noGeneration: true }, 'route_unverified'],
  ])('discards an answer from another %s, records its cost and does not retry', async (_case, answer, code) => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next(answer);
    const error = await refusal(ai.embed(embedOf(id)));
    expect(error.code).toBe('rejected_route');
    expect(error.message).toBe(`rejected_route: ${code}`);
    expect(fake.inferences()).toHaveLength(1);
    const rows = await callsOf(pools.owner, id);
    expect(rows.map((r) => [r.status, r.error_code, r.cost_micro_usd])).toEqual([['rejected_route', code, String(DEFAULT_COST_MICRO)]]);
    expect(error.callId).toBe(rows[0]?.id);
  });

  it.each([
    ['of another generation', { generation: { id: 'gen-another-call' } }],
    ['of another operation', { generation: { api_type: 'completions' } }],
  ])('takes no generation record %s as evidence: it keeps looking, then rejects the route', async (_case, answer) => {
    const id = await org();
    const { ai, fake } = gateway({ lookupAttempts: 3 });
    fake.next(answer);
    const error = await refusal(ai.embed(embedOf(id)));
    expect(error.message).toBe('rejected_route: route_unverified');
    expect(fake.lookups()).toHaveLength(3);
  });

  it('retries after a 429, a refused connection, a timeout, a cut body and a 200 that carries an error, recording each attempt', async () => {
    const id = await org();
    const { ai, fake } = gateway({ attempts: 6, timeoutMs: 200 });
    fake.next(
      { status: 429 },
      { connectError: true },
      { hang: true },
      { raw: '{"id":"gen-emb-1","model":"amazon/titan-embed-text-v2","data":[{"ind' },
      { raw: '{"error":{"code":502,"message":"Provider returned error"}}' },
    );
    const result = await ai.embed(embedOf(id));

    expect(result.vectors).toHaveLength(1);
    const rows = await callsOf(pools.owner, id);
    expect(rows.map((r) => [r.attempt, r.status, r.error_code, r.cost_micro_usd])).toEqual([
      [1, 'failed', 'rate_limited', '0'],
      [2, 'failed', 'connect_failed', '0'],
      // Sent and unanswered: it may have been charged, so its reservation stays counted.
      [3, 'outcome_unknown', 'timeout', null],
      [4, 'outcome_unknown', 'invalid_response', null],
      [5, 'outcome_unknown', 'invalid_response', null],
      [6, 'succeeded', null, String(DEFAULT_COST_MICRO)],
    ]);
    expect(new Set(rows.map((r) => r.request_id)).size).toBe(1);
    expect(fake.inferences()).toHaveLength(6);
  });

  it('gives up as unavailable when every attempt is rate limited', async () => {
    const id = await org();
    const { ai, fake } = gateway({ attempts: 3 });
    fake.next({ status: 429 }, { status: 429 }, { status: 429 });
    const error = await refusal(ai.embed(embedOf(id)));
    expect(error.code).toBe('unavailable');
    expect((await callsOf(pools.owner, id)).map((r) => r.error_code)).toEqual(['rate_limited', 'rate_limited', 'rate_limited']);
  });

  it('stops with its caller’s signal: nothing is sent once aborted, and the attempt in flight is cut and not retried', async () => {
    const id = await org();
    const { ai, fake } = gateway({ attempts: 3 });
    const aborted = new AbortController();
    aborted.abort(new Error('lease lost'));
    await expect(ai.embed({ ...embedOf(id), signal: aborted.signal })).rejects.toThrow('lease lost');
    expect(fake.inferences()).toHaveLength(0);

    fake.next({ hang: true });
    const live = new AbortController();
    const call = ai.embed({ ...embedOf(id), signal: live.signal });
    setTimeout(() => live.abort(new Error('worker stopping')), 50);
    await expect(call).rejects.toThrow('worker stopping');
    expect(fake.inferences()).toHaveLength(1);
    expect((await callsOf(pools.owner, id)).map((r) => r.status)).toEqual(['outcome_unknown']);
  });

  it('refuses vectors of another length than the profile fixes', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next({ dimensions: 1536 });
    const error = await refusal(ai.embed(embedOf(id)));
    expect([error.code, error.message]).toEqual(['invalid_output', 'invalid_output: invalid_vectors']);
    expect(fake.inferences()).toHaveLength(1);
  });
});

describe('the generation lookup (AI-D2)', () => {
  it('waits for a record that appears on a later try, and for its provider and region to be filled in', async () => {
    const id = await org();
    const { ai, fake } = gateway({ lookupAttempts: 4 });
    fake.next({ content: '{"ok":true}', generationMissingFor: 1, generationPendingFor: 2 });
    expect((await ai.complete(completionOf(id))).value).toEqual({ ok: true });
    expect(fake.lookups()).toHaveLength(4);
    expect((await callsOf(pools.owner, id))[0]).toMatchObject({ provider: 'Amazon Bedrock', data_region: 'europe' });
  });

  it('gives each try a short timeout of its own', async () => {
    const id = await org();
    const { ai, fake } = gateway({ timeoutMs: 60_000, lookupTimeoutMs: 50, lookupAttempts: 2 });
    fake.next({ content: '{"ok":true}', generationHang: true });
    const started = performance.now();
    expect((await refusal(ai.complete(completionOf(id)))).message).toBe('rejected_route: route_unverified');
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it.each([
    ['generation id outside the documented format', { id: 'LOTE-12345' }, 'route_unverified', 'generation_id'],
    ['generation id with other characters', { id: 'gen-<b>MARKER</b>' }, 'route_unverified', 'generation_id'],
    ['generation id longer than 128 characters', { id: `gen-${'x'.repeat(130)}MARKER` }, 'route_unverified', 'generation_id'],
    ['provider name the profile does not accept', { provider: 'Paciente Ana Garcia' }, 'provider_not_accepted', 'provider'],
    ['model the profile does not accept', { model: 'anthropic/MARKER' }, 'model_not_accepted', 'model'],
    ['data region other than europe', { region: 'europe MARKER' }, 'region_not_accepted', 'data_region'],
  ])('keeps a %s out of the URLs and the row, stored as unknown', async (_case, answer, code, column) => {
    const id = await org();
    const marker = randomUUID();
    const { ai, fake } = gateway();
    const scripted = Object.fromEntries(Object.entries(answer).map(([k, v]) => [k, v.replace('MARKER', marker)]));
    fake.next({ ...scripted, content: '{"ok":true}' });
    const error = await refusal(ai.complete(completionOf(id)));
    expect(error.message).toBe(`rejected_route: ${code}`);
    const [value] = Object.values(scripted);
    expect(fake.received.some((r) => r.url.includes(value ?? '-'))).toBe(false);
    const [row] = await callsOf(pools.owner, id);
    expect(row?.[column as 'model']).toBe('unknown');
    expect(await rowText(row?.id ?? '')).not.toContain(value);
  });
});

describe('complete()', () => {
  it('sends a strict JSON schema, parses the answer and records the prompt version', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next({ content: '{"ok":true}' });
    const result = await ai.complete(completionOf(id));

    expect(result.value).toEqual({ ok: true });
    const [sent] = fake.inferences();
    expect(sent?.url).toBe(`${EU_BASE}chat/completions`);
    expect(sent?.body).toMatchObject({
      model: 'anthropic/claude-sonnet-5.5',
      reasoning: { effort: 'medium' },
      max_tokens: 16_384,
      response_format: { type: 'json_schema', json_schema: { name: 'verdict', strict: true } },
    });
    // The pinned endpoint does not list it: with require_parameters the request would reach no provider.
    expect(sent?.body).not.toHaveProperty('temperature');
    const [row] = await callsOf(pools.owner, id);
    expect(row).toMatchObject({ status: 'succeeded', prompt_version: 'eval-1', input_items: 2, output_hash: sha256('{"ok":true}') });
  });

  it('retries a 429, which never reached a provider', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next({ status: 429 }, { content: '{"ok":false}' });
    expect((await ai.complete(completionOf(id))).value).toEqual({ ok: false });
    expect((await callsOf(pools.owner, id)).map((r) => r.status)).toEqual(['failed', 'succeeded']);
  });

  it.each([
    ['a timeout', { hang: true }, 'timeout'],
    ['a timeout while reading the body', { stallBody: true }, 'timeout'],
    ['a cut body', { raw: '{"id":"gen-1","model":"anthropic/claude-sonnet-5.5","choices":[{"message":{"content":"{\\"ok' }, 'invalid_response'],
    ['a 200 that carries an error', { raw: '{"error":{"code":502,"message":"Provider returned error"}}' }, 'invalid_response'],
    ['a server error', { status: 502 }, 'server_error'],
    ['a 408', { status: 408 }, 'request_timeout'],
  ])('leaves the outcome unknown after %s, without retrying, and keeps the reservation counted', async (_case, answer, code) => {
    const id = await org();
    const { ai, fake } = gateway({ timeoutMs: 200 });
    fake.next(answer);
    const error = await refusal(ai.complete(completionOf(id)));
    expect(error.code).toBe('outcome_unknown');
    expect(fake.inferences()).toHaveLength(1);
    const rows = await callsOf(pools.owner, id);
    expect(rows.map((r) => [r.status, r.error_code, r.cost_micro_usd])).toEqual([['outcome_unknown', code, null]]);
  });

  it.each([
    ['a provider', { provider: 'Azure', content: '{"ok":true}' }, 'provider_not_accepted'],
    ['a model', { model: 'anthropic/claude-opus-5.5', content: '{"ok":true}' }, 'model_not_accepted'],
  ])('never uses an answer from %s the profile does not accept', async (_case, answer, code) => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next(answer);
    const error = await refusal(ai.complete(completionOf(id)));
    expect([error.code, error.message]).toEqual(['rejected_route', `rejected_route: ${code}`]);
  });

  it.each([
    ['cut by max_tokens', { content: '{"ok":tr', finishReason: 'length' }, 'truncated_output'],
    ['not JSON', { content: 'Sí, está bien.' }, 'invalid_json'],
  ])('refuses an answer %s', async (_case, answer, code) => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next(answer);
    const error = await refusal(ai.complete(completionOf(id)));
    expect([error.code, error.message]).toEqual(['invalid_output', `invalid_output: ${code}`]);
    const [row] = await callsOf(pools.owner, id);
    expect([row?.status, row?.cost_micro_usd]).toEqual(['failed', String(DEFAULT_COST_MICRO)]);
  });

  it.each([
    ['throws', (marker: string) => (v: unknown) => {
      if (typeof (v as { ok?: unknown }).ok !== 'boolean') throw new Error(`ok must be a boolean, not ${marker}`);
      return v;
    }],
    ['rejects later', (marker: string) => async (v: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (typeof (v as { ok?: unknown }).ok !== 'boolean') throw new Error(`ok must be a boolean, not ${marker}`);
      return v;
    }],
  ])("refuses an answer the caller's validator %s, without its message, and never settles it as succeeded", async (_case, validator) => {
    const id = await org();
    const marker = randomUUID();
    const { ai, fake } = gateway();
    fake.next({ content: `{"ok":"${marker}"}` });
    const error = await refusal(ai.complete(completionOf(id, { parse: validator(marker) })));
    expect(error.message).toBe('invalid_output: schema_mismatch');
    expect(error.message).not.toContain(marker);
    expect((await callsOf(pools.owner, id)).map((r) => [r.status, r.error_code])).toEqual([['failed', 'schema_mismatch']]);
  });

  it('awaits an asynchronous validator and returns its value', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next({ content: '{"ok":true}' });
    const result = await ai.complete(completionOf(id, { parse: (v: unknown) => Promise.resolve({ checked: v }) }));
    expect(result.value).toEqual({ checked: { ok: true } });
  });

  it.each([
    ['a 4xx', 404, 'http_404'],
    ['a 503: no provider meets the routing requirements', 503, 'no_route'],
  ])('refuses without retrying after %s', async (_case, status, code) => {
    const id = await org();
    const { ai, fake } = gateway();
    fake.next({ status });
    const error = await refusal(ai.complete(completionOf(id)));
    expect([error.code, error.message]).toEqual(['refused', `refused: ${code}`]);
    expect(fake.inferences()).toHaveLength(1);
    expect((await callsOf(pools.owner, id)).map((r) => [r.status, r.cost_micro_usd])).toEqual([['failed', '0']]);
  });

  it('sends the messages as they come, already protected, and restores the terms of the validated answer (EVL-D7)', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    const p = createPseudonymizer(['Acme Pharma']);
    const user = p.forward('El proveedor Acme Pharma entregó el lote.');
    fake.next({ content: '{"who":"[[TERM-001]]","quote":"proveedor [[TERM-001]] entregó"}' });
    const seen: unknown[] = [];
    const parse = (v: unknown) => {
      seen.push(v);
      return v;
    };
    const messages = [
      { role: 'system' as const, content: 'Un ejemplo de marcador: [[TERM-001]].' },
      { role: 'user' as const, content: user },
    ];
    const result = await ai.complete(completionOf(id, { restorer: p.restorer([user]), parse, messages }));
    // The schema saw what the model wrote, markers included; the caller gets the terms back.
    expect(seen).toEqual([{ who: '[[TERM-001]]', quote: 'proveedor [[TERM-001]] entregó' }]);
    expect(result.value).toEqual({ who: 'Acme Pharma', quote: 'proveedor Acme Pharma entregó' });
    expect(result.written).toEqual({ who: '[[TERM-001]]', quote: 'proveedor [[TERM-001]] entregó' });
    // Nothing is pseudonymized again on the way out: the template's example and the protected text go as they are.
    const sent = fake.inferences()[0]?.body as { messages: { content: string }[] };
    expect(sent.messages.map((m) => m.content)).toEqual(['Un ejemplo de marcador: [[TERM-001]].', 'El proveedor [[TERM-001]] entregó el lote.']);
    expect(fake.inferences()[0]?.text ?? '').not.toContain('Acme');
  });

  it('parses an answer whose restored terms carry a quote or a backslash, and hashes the raw answer', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    const p = createPseudonymizer(['Laboratorios "Norte"', 'Sala C:\\Limpia']);
    const user = p.forward('Laboratorios "Norte" limpió la Sala C:\\Limpia.');
    const raw = '{"who":"[[TERM-001]]","where":["[[TERM-002]]"],"n":1}';
    fake.next({ content: raw });
    const result = await ai.complete(completionOf(id, { restorer: p.restorer([user]) }));
    expect(result.value).toEqual({ who: 'Laboratorios "Norte"', where: ['Sala C:\\Limpia'], n: 1 });
    const [row] = await callsOf(pools.owner, id);
    expect([row?.status, row?.output_hash]).toEqual(['succeeded', sha256(raw)]);
  });

  it('refuses, with a restorer, a validated value that is not plain objects and arrays', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    const p = createPseudonymizer(['Acme Pharma']);
    fake.next({ content: '{"who":"[[TERM-001]]"}' });
    const error = await refusal(ai.complete(completionOf(id, { restorer: p.restorer([p.forward('Acme Pharma')]), parse: (v: unknown) => new Map(Object.entries(v as object)) })));
    expect([error.code, error.message]).toEqual(['invalid_output', 'invalid_output: schema_mismatch']);
  });

  it('records every attempt under the request id the caller gives, and lists them in order', async () => {
    const id = await org();
    const requestId = randomUUID();
    const { ai, fake } = gateway();
    // The first attempt never reached a provider (429), the second answered.
    fake.next({ status: 429 }, { content: '{"ok":true}' });
    await ai.complete(completionOf(id, { requestId }));
    const rows = await callsOf(pools.owner, id);
    expect(rows.map((r) => [r.request_id, r.attempt, r.status])).toEqual([
      [requestId, 1, 'failed'],
      [requestId, 2, 'succeeded'],
    ]);
    const listed = await withTenant(schemaDb<AiDB>(pools.app, 'ai'), id, null, (trx) => requestCalls(trx, id, requestId));
    expect(listed.map((c) => [c.callId, c.attempt, c.status, c.errorCode, c.costMicroUsd])).toEqual([
      [rows[0]?.id, 1, 'failed', 'rate_limited', 0],
      [rows[1]?.id, 2, 'succeeded', null, DEFAULT_COST_MICRO],
    ]);
    expect(listed[1]).toMatchObject({ reservedMicroUsd: Number(rows[1]?.reserved_micro_usd), provider: 'Amazon Bedrock', model: 'anthropic/claude-sonnet-5.5' });
    // Another organization's scope sees none of them.
    expect(await withTenant(schemaDb<AiDB>(pools.app, 'ai'), randomUUID(), null, (trx) => requestCalls(trx, id, requestId))).toEqual([]);
  });

  it('refuses a request id another call used, and a malformed one, before sending or reserving anything', async () => {
    const id = await org();
    const requestId = randomUUID();
    const { ai, fake } = gateway();
    fake.next({ content: '{"ok":true}' });
    await ai.complete(completionOf(id, { requestId }));
    const again = await refusal(ai.complete(completionOf(id, { requestId })));
    expect([again.code, again.message]).toEqual(['invalid_request', 'invalid_request: the request id is already used']);
    const malformed = await refusal(ai.complete(completionOf(id, { requestId: 'not-a-uuid' })));
    expect(malformed.code).toBe('invalid_request');
    expect(fake.inferences()).toHaveLength(1);
    expect((await callsOf(pools.owner, id)).map((r) => r.request_id)).toEqual([requestId]);
  });

  it('cannot settle an attempt abandoned meanwhile: the late answer is record_failed and the row stays unknown', async () => {
    const id = await org();
    const requestId = randomUUID();
    const { ai, fake } = gateway();
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    fake.next({ gate, content: '{"ok":true}' });
    const call = ai.complete(completionOf(id, { requestId }));
    await expect.poll(async () => (await callsOf(pools.owner, id)).length).toBe(1);
    const abandoned = await withTenant(schemaDb<AiDB>(pools.app, 'ai'), id, null, (trx) => abandonDispatched(trx, id, requestId, new Date(Date.now() + 60_000)));
    expect(abandoned).toBe(1);
    open();
    const error = await refusal(call);
    const [row] = await callsOf(pools.owner, id);
    expect([error.code, error.callId]).toEqual(['record_failed', row?.id]);
    expect([row?.status, row?.error_code, row?.cost_micro_usd]).toEqual(['outcome_unknown', 'abandoned', null]);
  });

  it('reports a result whose row could not be settled as record_failed, with the call id, instead of returning it', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    fake.next({ gate, content: '{"ok":true}' });
    const call = ai.complete(completionOf(id));
    await expect.poll(async () => (await callsOf(pools.owner, id)).length).toBe(1);
    // Something else settles the row while the answer is on its way.
    await pools.owner.query(`update ai.calls set status = 'failed', error_code = 'test', finished_at = now() where organization_id = $1`, [id]);
    open();
    const error = await refusal(call);
    const [row] = await callsOf(pools.owner, id);
    expect([error.code, error.callId]).toEqual(['record_failed', row?.id]);
  });
});

describe('record_failed', () => {
  it('carries the database error code of a failed settlement, and nothing else', async () => {
    const id = await org();
    const { ai, fake } = gateway();
    // A token count beyond ai.calls' integer columns makes the settlement itself fail (22003).
    fake.next({ content: '{"ok":true}', promptTokens: 3_000_000_000 });
    const error = await refusal(ai.complete(completionOf(id)));
    const [row] = await callsOf(pools.owner, id);
    expect([error.message, error.callId, row?.status]).toEqual(['record_failed: the attempt could not be settled (pg 22003)', row?.id, 'dispatched']);
  });
});

describe('settings', () => {
  it.each([[0], [11], [2.5]])('refuses %d attempts per call before any call', (attempts) => {
    expect(() => createAi({ pool: pools.app, apiKey: 'k', attempts })).toThrow(AiError);
  });
});

describe('budget (AI-D4)', () => {
  it('sends nothing without a budget, or when the worst case does not fit', async () => {
    const { ai, fake } = gateway();
    expect((await refusal(ai.embed(embedOf(randomUUID())))).code).toBe('budget_exhausted');
    const tight = await org(1);
    expect((await refusal(ai.complete(completionOf(tight)))).code).toBe('budget_exhausted');
    expect(fake.received).toEqual([]);
    expect(await callsOf(pools.owner, tight)).toEqual([]);
  });

  it('counts the settled cost of an answered attempt and the reservation of an unknown one', async () => {
    // Calibrate the worst case of this request on an organization of its own.
    const { ai, fake } = gateway({ timeoutMs: 200 });
    const probe = await org();
    await ai.complete(completionOf(probe));
    const reserved = Number((await callsOf(pools.owner, probe))[0]?.reserved_micro_usd);
    expect(reserved).toBeGreaterThan(10 * DEFAULT_COST_MICRO);

    // Two calls fit (each reserves R and settles at 123); a third would need 2 × 123 + R, one more
    // than the limit, so the settled costs, not the reservations, are what count.
    const id = await org(reserved + 2 * DEFAULT_COST_MICRO - 1);
    await ai.complete(completionOf(id));
    await ai.complete(completionOf(id));
    expect((await refusal(ai.complete(completionOf(id)))).code).toBe('budget_exhausted');

    const other = await org(2 * reserved);
    fake.next({ hang: true });
    expect((await refusal(ai.complete(completionOf(other)))).code).toBe('outcome_unknown');
    await ai.complete(completionOf(other));
    // reserved (unknown) + 123 (settled) + reserved > 2 × reserved.
    expect((await refusal(ai.complete(completionOf(other)))).code).toBe('budget_exhausted');
  });

  it('is never exceeded by concurrent calls: reservations of one organization take turns', async () => {
    const { ai, fake } = gateway({ attempts: 1 });
    const probe = await org();
    await ai.complete(completionOf(probe));
    const reserved = Number((await callsOf(pools.owner, probe))[0]?.reserved_micro_usd);

    // Room for three reservations and a half. Every answer waits until all ten calls have been
    // reserved or refused, so the ones in flight still count at their worst case.
    const id = await org(3 * reserved + Math.floor(reserved / 2));
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    fake.next(...Array.from({ length: 10 }, () => ({ gate, content: '{"ok":true}' })));
    let refusals = 0;
    const calls = Array.from({ length: 10 }, () =>
      ai.complete(completionOf(id)).catch((error: unknown) => {
        refusals++;
        throw error;
      }),
    );
    const settled = Promise.allSettled(calls);
    // Every refusal comes before the gate opens: once the three in flight settle at their real
    // cost there would be room again.
    await expect.poll(() => refusals, { timeout: 10_000 }).toBe(7);
    open();
    const results = await settled;

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refused.map((r) => (r.reason as AiError).code)).toEqual(Array(7).fill('budget_exhausted'));
    const rows = await callsOf(pools.owner, id);
    expect(rows.reduce((sum, r) => sum + Number(r.reserved_micro_usd), 0)).toBeLessThanOrEqual(3 * reserved + Math.floor(reserved / 2));
  });

  it('keeps the platform budget apart from every organization', async () => {
    const { ai } = gateway();
    await platformBudget(pools.owner);
    const result = await ai.embed(embedOf(null));
    expect((await callsOf(pools.owner, null)).map((r) => r.id)).toContain(result.callId);
  });
});