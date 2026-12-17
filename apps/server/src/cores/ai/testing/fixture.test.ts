import { describe, expect, it } from 'vitest';
import { fixtureEntry } from './fixture.ts';

describe('fixtureEntry', () => {
  it('keeps only the fields the gateway reads and empties the vectors', () => {
    const answer = {
      id: 'gen-1',
      object: 'list',
      model: 'amazon/titan-embed-text-v2',
      provider: 'Amazon Bedrock',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2], extra: 'x' }],
      usage: { prompt_tokens: 8, total_tokens: 8, cost: 0.00000016, cost_details: { upstream_inference_cost: 1 } },
    };
    const generation = { data: { id: 'gen-1', api_type: 'embeddings', model: 'amazon/titan-embed-text-v2', provider_name: 'Amazon Bedrock', data_region: 'europe', total_cost: 0.00000016, user_agent: 'node', origin: 'x', external_user: 'u' } };
    expect(fixtureEntry(answer, generation)).toEqual({
      answer: {
        id: 'gen-1',
        object: 'list',
        model: 'amazon/titan-embed-text-v2',
        data: [{ object: 'embedding', index: 0, embedding: [] }],
        usage: { prompt_tokens: 8, total_tokens: 8, cost: 0.00000016 },
      },
      generation: { data: { id: 'gen-1', api_type: 'embeddings', model: 'amazon/titan-embed-text-v2', provider_name: 'Amazon Bedrock', data_region: 'europe', total_cost: 0.00000016 } },
    });
  });

  it('keeps the message of a chat answer and no generation when there is none', () => {
    const answer = { id: 'gen-2', model: 'm', system_fingerprint: 'fp', choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: '{}', refusal: null } }] };
    expect(fixtureEntry(answer, undefined)).toEqual({
      answer: { id: 'gen-2', model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] },
      generation: null,
    });
  });
});