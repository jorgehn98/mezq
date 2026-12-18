import { describe, expect, it } from 'vitest';
import { ApiError } from './api.ts';
import { createQueryClient } from './query-client.ts';

describe('the query client', () => {
  it('drops data whose access was withdrawn; a later transient failure does not bring it back, a new allowed read does', async () => {
    const client = createQueryClient();
    const key = ['as', 'u1', 'org', 'lab', 'cases', 'detail', 'c1'];
    const answers: (() => unknown)[] = [
      () => ({ title: 'Etiqueta ilegible' }),
      () => {
        throw new ApiError(403, 'forbidden');
      },
      () => {
        throw new ApiError(503, 'internal');
      },
      () => ({ title: 'Etiqueta ilegible' }),
    ];
    const read = () => client.fetchQuery({ queryKey: key, queryFn: () => Promise.resolve().then(answers.shift() as () => unknown), staleTime: 0 });

    await read();
    expect(client.getQueryData(key)).toEqual({ title: 'Etiqueta ilegible' });
    await expect(read()).rejects.toMatchObject({ status: 403 });
    expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryState(key)?.error).toMatchObject({ status: 403 });
    await expect(read()).rejects.toMatchObject({ status: 503 });
    expect(client.getQueryData(key)).toBeUndefined();
    await read();
    expect(client.getQueryData(key)).toEqual({ title: 'Etiqueta ilegible' });
  });

  it('keeps the data through a transient failure', async () => {
    const client = createQueryClient();
    const key = ['org', 'lab'];
    await client.fetchQuery({ queryKey: key, queryFn: () => Promise.resolve({ name: 'Lab' }) });
    await expect(
      client.fetchQuery({
        queryKey: key,
        staleTime: 0,
        queryFn: () => Promise.reject(new ApiError(503, 'internal')),
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(client.getQueryData(key)).toEqual({ name: 'Lab' });
  });
});