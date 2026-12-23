import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { OPENROUTER_BASE_URL, type Fetch } from '../openrouter.ts';
import { PROFILES } from '../profiles.ts';
import type { Fixture } from './fixture.ts';

// A fake of OpenRouter's EU API for the AI tests. It answers with the shapes of the fixture, by
// default from the route a profile accepts, and each test scripts the next answers to break it:
// another provider or model, a 429, a hang until the client's timeout, a cut body. It runs in
// process, behind the `fetch` the gateway is given, and refuses any URL outside the EU base.
//
// By default an embeddings answer has an `embd-…` id and no generation record, as the docs show it,
// so embeddings fail closed (route_unverified) until `pnpm ai:smoke` shows how a live one is
// verified (AI-D2). `embeddingRecords: true` gives them a record, for the rest of the behaviour.

const fixture = JSON.parse(readFileSync(new URL('./openrouter-fixture.json', import.meta.url), 'utf8')) as Fixture;

function template(model: string) {
  const profile = Object.values(PROFILES).find((p) => p.model === model) ?? PROFILES['completion-sonnet-5-5-medium'];
  const entry = fixture.profiles[profile.id];
  if (!entry) throw new Error(`the fixture has no ${profile.id}`);
  // A profile recorded without a generation borrows another's record shape.
  const generation = entry.generation ?? Object.values(fixture.profiles).find((e) => e.generation)?.generation;
  return { answer: entry.answer, generation: generation?.data ?? {} };
}

/** How the fake answers the next inference request (embeddings or chat). Unset fields take the defaults. */
export interface Answer {
  /** HTTP status of the answer; 200 by default. */
  status?: number;
  /** A raw body instead of the generated one: a cut JSON, an error object. */
  raw?: string;
  /** The answer's id instead of a fresh one. */
  id?: string;
  /** `provider_name` of the generation record; 'Amazon Bedrock' by default. */
  provider?: string;
  /** Model in the answer and the generation record; the requested model by default. */
  model?: string;
  /** `data_region` of the generation record; 'europe' by default. */
  region?: string;
  /** `usage.cost` in USD; omitted when null. */
  cost?: number | null;
  /** No generation record for this answer. */
  noGeneration?: boolean;
  /** Fields that replace the generation record's (another id, another api_type). */
  generation?: Record<string, unknown>;
  /** Lookups answered 404 before the record appears. */
  generationMissingFor?: number;
  /** Lookups after that answered with provider_name and data_region still null. */
  generationPendingFor?: number;
  /** The generation lookup never answers: its own timeout aborts it. */
  generationHang?: boolean;
  /** Fails before sending, as undici does when the connection is refused. */
  connectError?: boolean;
  /** Never answers: the client's timeout aborts it. */
  hang?: boolean;
  /** Answers 200 and sends part of the body, then nothing until the client's timeout. */
  stallBody?: boolean;
  /** Waits for this before answering. */
  gate?: Promise<void>;
  /** `usage.prompt_tokens` instead of the default. */
  promptTokens?: number;
  /** Chat only: `usage.completion_tokens` instead of the default. */
  completionTokens?: number;
  /** Embeddings only: the length of every vector, instead of the requested dimensions. */
  dimensions?: number;
  /** Chat only: the message content and finish reason. */
  content?: string;
  finishReason?: string;
}

/** What the fake received, without the Authorization header's value. */
export interface Received {
  method: string;
  url: string;
  hadKey: boolean;
  redirect: RequestInit['redirect'];
  hasSignal: boolean;
  /** The body exactly as received. */
  text: string;
  body: Record<string, unknown> | null;
}

export const DEFAULT_COST = 0.000123;

interface Lookup {
  record: Record<string, unknown>;
  answer: Answer;
  count: number;
}

/** A promise that rejects when `signal` aborts, as fetch does. */
/** On the signal the client gave, never the Request's own: that one is garbage collected with the Request, and its abort would never come. */
function untilAborted(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return reject(new Error('the client set no deadline'));
    const abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

export function fakeOpenRouter(options: { embeddingRecords?: boolean } = {}) {
  const received: Received[] = [];
  const script: Answer[] = [];
  const lookups = new Map<string, Lookup>();
  // The scripted answer of each request, for its handler.
  const answers = new WeakMap<Request, Answer>();
  // Bodies handed to the client and neither read to the end nor cancelled.
  const open = new Set<number>();
  let bodies = 0;
  const app = new Hono();

  function record(id: string, model: string, answer: Answer, apiType: 'embeddings' | 'completions') {
    if (answer.noGeneration || (apiType === 'embeddings' && !options.embeddingRecords)) return;
    lookups.set(id, {
      answer,
      count: 0,
      record: {
        ...template(model).generation,
        id,
        api_type: apiType,
        model,
        provider_name: answer.provider ?? 'Amazon Bedrock',
        data_region: answer.region ?? 'europe',
        total_cost: answer.cost ?? DEFAULT_COST,
        ...answer.generation,
      },
    });
  }

  const usage = (answer: Answer, base: Record<string, unknown>) => ({ ...base, ...(answer.cost === null ? {} : { cost: answer.cost ?? DEFAULT_COST }) });

  app.post('/api/v1/embeddings', async (c) => {
    const answer = answers.get(c.req.raw) ?? {};
    const body = await c.req.json<{ model: string; input: string[]; dimensions?: number }>();
    const id = answer.id ?? (options.embeddingRecords ? `gen-emb-${randomUUID()}` : `embd-${randomUUID()}`);
    const model = answer.model ?? body.model;
    record(id, model, answer, 'embeddings');
    const dimensions = answer.dimensions ?? body.dimensions ?? 1024;
    return c.json({
      ...template(body.model).answer,
      id,
      model,
      data: body.input.map((_, index) => ({ object: 'embedding', index, embedding: Array.from({ length: dimensions }, (_, i) => ((index + 1) * (i + 1)) / 1e6) })),
      usage: usage(answer, { prompt_tokens: 8, total_tokens: 8 }),
    });
  });

  app.post('/api/v1/chat/completions', async (c) => {
    const answer = answers.get(c.req.raw) ?? {};
    const body = await c.req.json<{ model: string }>();
    const id = answer.id ?? `gen-${randomUUID()}`;
    const model = answer.model ?? body.model;
    record(id, model, answer, 'completions');
    const base = template(body.model).answer as { choices: Record<string, unknown>[] };
    return c.json({
      ...base,
      id,
      model,
      choices: [{ ...base.choices[0], finish_reason: answer.finishReason ?? 'stop', message: { role: 'assistant', content: answer.content ?? '{}' } }],
      usage: usage(answer, { prompt_tokens: answer.promptTokens ?? 10, completion_tokens: answer.completionTokens ?? 15, total_tokens: (answer.promptTokens ?? 10) + (answer.completionTokens ?? 15) }),
    });
  });

  app.get('/api/v1/generation', (c) => {
    const lookup = lookups.get(c.req.query('id') ?? '');
    if (!lookup) return c.json({ error: { code: 404, message: 'Generation not found' } }, 404);
    lookup.count++;
    const { generationMissingFor = 0, generationPendingFor = 0 } = lookup.answer;
    if (lookup.count <= generationMissingFor) return c.json({ error: { code: 404, message: 'Generation not found' } }, 404);
    if (lookup.count <= generationMissingFor + generationPendingFor) return c.json({ data: { ...lookup.record, provider_name: null, data_region: null } });
    return c.json({ data: lookup.record });
  });

  /** The same answer, with its body tracked until it is read to the end or cancelled. */
  function tracked(response: Response): Response {
    if (!response.body) return response;
    const id = bodies++;
    open.add(id);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          open.delete(id);
          controller.close();
        } else controller.enqueue(value);
      },
      cancel() {
        open.delete(id);
        return reader.cancel();
      },
    });
    return new Response(stream, { status: response.status, headers: response.headers });
  }

  const fetch: Fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = request.method === 'POST' ? await request.clone().text() : '';
    received.push({
      method: request.method,
      url: request.url,
      hadKey: /^Bearer \S+$/.test(request.headers.get('authorization') ?? ''),
      redirect: init.redirect,
      hasSignal: init.signal instanceof AbortSignal,
      text,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    });
    if (!request.url.startsWith(`${OPENROUTER_BASE_URL}/`)) throw new Error(`the fake refuses ${new URL(request.url).origin}`);
    if (request.method === 'GET') {
      const lookup = lookups.get(new URL(request.url).searchParams.get('id') ?? '');
      if (lookup?.answer.generationHang) return untilAborted(init.signal);
      return tracked(await app.fetch(request));
    }

    const answer = script.shift() ?? {};
    if (answer.connectError) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (answer.hang) return untilAborted(init.signal);
    await answer.gate;
    if (answer.stallBody) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":"gen-'));
          untilAborted(init.signal).catch((error: unknown) => controller.error(error));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (answer.status !== undefined && answer.status !== 200) {
      return tracked(new Response(JSON.stringify({ error: { code: answer.status, message: 'fake error' } }), { status: answer.status }));
    }
    if (answer.raw !== undefined) return tracked(new Response(answer.raw, { status: 200, headers: { 'content-type': 'application/json' } }));
    answers.set(request, answer);
    return tracked(await app.fetch(request));
  };

  return {
    fetch,
    received,
    /** Scripts the next inference answers, in order; later requests take the defaults. */
    next(...answers: Answer[]) {
      script.push(...answers);
    },
    /** The inference requests received (embeddings and chat), oldest first. */
    inferences: () => received.filter((r) => r.method === 'POST'),
    /** The generation lookups received, oldest first. */
    lookups: () => received.filter((r) => r.method === 'GET'),
    /** Bodies the client left neither read nor cancelled. */
    openBodies: () => open.size,
  };
}