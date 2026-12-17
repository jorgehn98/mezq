// The shape of openrouter-fixture.json: per profile, the answer to one synthetic request and its
// generation record, reduced to the fields the gateway reads. `pnpm ai:smoke --record` writes it
// with fixtureEntry, the fake reads it.

export interface FixtureEntry {
  answer: Record<string, unknown>;
  generation: { data: Record<string, unknown> } | null;
}

export interface Fixture {
  source: string;
  profiles: Record<string, FixtureEntry>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isObject(value)) return {};
  return Object.fromEntries(keys.filter((k) => k in value).map((k) => [k, value[k]]));
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

/** The fields of a live answer and its generation record worth keeping; vectors are emptied. */
export function fixtureEntry(answer: unknown, generation: unknown): FixtureEntry {
  const kept = pick(answer, ['id', 'object', 'model']);
  if (isObject(answer) && 'data' in answer) {
    kept.data = list(answer.data).map((item) => ({ ...pick(item, ['object', 'index']), embedding: [] }));
  }
  if (isObject(answer) && 'choices' in answer) {
    kept.choices = list(answer.choices).map((choice) => ({
      ...pick(choice, ['index', 'finish_reason']),
      message: pick(isObject(choice) ? choice.message : undefined, ['role', 'content']),
    }));
  }
  if (isObject(answer) && 'usage' in answer) kept.usage = pick(answer.usage, ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cost']);
  const data = isObject(generation) ? generation.data : undefined;
  return {
    answer: kept,
    generation: isObject(data) ? { data: pick(data, ['id', 'api_type', 'model', 'provider_name', 'data_region', 'total_cost']) } : null,
  };
}