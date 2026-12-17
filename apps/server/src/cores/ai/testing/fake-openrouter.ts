import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { OPENROUTER_BASE_URL, type Fetch } from '../openrouter.ts';

// A fake of OpenRouter's EU API for the AI tests. It answers with the shapes of the recorded
// fixture, by default from the route a profile accepts, and each test scripts the next answers to
// break it: another provider or model, a 429, a hang until the client's timeout, a cut body. It
// runs in process, behind the `fetch` the gateway is given, and refuses any URL outside the EU base.

const fixture = JSON.parse(readFileSync(new URL('./openrouter-fixture.json', import.meta.url), 'utf8')) as {
  embeddings: Record<string, unknown>;
  chatCompletion: Record<string, unknown> & { choices: Record<string, unknown>[] };
  generation: { data: Record<string, unknown> };
};

/** How the fake answers the next inference request (embeddings or chat). Unset fields take the defaults. */
export interface Answer {
  /** HTTP status of the answer; 200 by default. */
  status?: number;
  /** A raw body instead of the generated one: a cut JSON, an error object. */
  raw?: string;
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
  /** Fails before sending, as undici does when the connection is refused. */
  connectError?: boolean;
  /** Never answers: the client's timeout aborts it. */
  hang?: boolean;
  /** Waits for this before answering. */
  gate?: Promise<void>;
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
  /** The body exactly as received. */
  text: string;
  body: Record<string, unknown> | null;
}

export const DEFAULT_COST = 0.000123;

export function fakeOpenRouter() {
  const received: Received[] = [];
  const script: Answer[] = [];
  const generations = new Map<string, Record<string, unknown>>();
  // The scripted answer of each request, for its handler.
  const answers = new WeakMap<Request, Answer>();
  const app = new Hono();

  function record(id: string, model: string, answer: Answer, apiType: string) {
    if (answer.noGeneration) return;
    generations.set(id, {
      ...fixture.generation.data,
      id,
      api_type: apiType,
      model,
      provider_name: answer.provider ?? 'Amazon Bedrock',
      data_region: answer.region ?? 'europe',
      total_cost: answer.cost ?? DEFAULT_COST,
    });
  }

  app.post('/api/v1/embeddings', async (c) => {
    const answer = answers.get(c.req.raw) ?? {};
    const body = await c.req.json<{ model: string; input: string[]; dimensions?: number }>();
    const id = `gen-emb-${randomUUID()}`;
    const model = answer.model ?? body.model;
    record(id, model, answer, 'embeddings');
    const dimensions = answer.dimensions ?? body.dimensions ?? 1024;
    return c.json({
      ...fixture.embeddings,
      id,
      model,
      data: body.input.map((_, index) => ({ object: 'embedding', index, embedding: Array.from({ length: dimensions }, (_, i) => ((index + 1) * (i + 1)) / 1e6) })),
      usage: { prompt_tokens: 8, total_tokens: 8, ...(answer.cost === null ? {} : { cost: answer.cost ?? DEFAULT_COST }) },
    });
  });

  app.post('/api/v1/chat/completions', async (c) => {
    const answer = answers.get(c.req.raw) ?? {};
    const body = await c.req.json<{ model: string }>();
    const id = `gen-${randomUUID()}`;
    const model = answer.model ?? body.model;
    record(id, model, answer, 'completions');
    const [choice] = fixture.chatCompletion.choices;
    return c.json({
      ...fixture.chatCompletion,
      id,
      model,
      choices: [{ ...choice, finish_reason: answer.finishReason ?? 'stop', message: { role: 'assistant', content: answer.content ?? '{}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25, ...(answer.cost === null ? {} : { cost: answer.cost ?? DEFAULT_COST }) },
    });
  });

  app.get('/api/v1/generation', (c) => {
    const data = generations.get(c.req.query('id') ?? '');
    return data ? c.json({ data }) : c.json({ error: { code: 404, message: 'Generation not found' } }, 404);
  });

  const fetch: Fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = request.method === 'POST' ? await request.clone().text() : '';
    received.push({
      method: request.method,
      url: request.url,
      hadKey: /^Bearer \S+$/.test(request.headers.get('authorization') ?? ''),
      text,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    });
    if (!request.url.startsWith(`${OPENROUTER_BASE_URL}/`)) throw new Error(`the fake refuses ${new URL(request.url).origin}`);
    if (request.method === 'GET') return app.fetch(request);

    const answer = script.shift() ?? {};
    if (answer.connectError) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (answer.hang) {
      return new Promise<Response>((_, reject) => {
        const abort = () => reject(request.signal.reason instanceof Error ? request.signal.reason : new Error('aborted'));
        if (request.signal.aborted) abort();
        else request.signal.addEventListener('abort', abort, { once: true });
      });
    }
    await answer.gate;
    if (answer.status !== undefined && answer.status !== 200) {
      return new Response(JSON.stringify({ error: { code: answer.status, message: 'fake error' } }), { status: answer.status });
    }
    if (answer.raw !== undefined) return new Response(answer.raw, { status: 200, headers: { 'content-type': 'application/json' } });
    answers.set(request, answer);
    return app.fetch(request);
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
  };
}