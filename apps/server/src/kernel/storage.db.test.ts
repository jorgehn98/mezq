import { createHash, randomUUID } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localStorageConfig } from './testing/local-db.ts';
import { createObjectStore, StorageError } from './storage.ts';

// Against the S3 protocol of the local stack's Storage (decision 0014): streaming, copy and errors.
const config = localStorageConfig();
const store = createObjectStore(config);
const bucket = `test-${randomUUID()}`;
const admin = new AwsClient({ ...config, service: 's3', retries: 0 });
const bucketUrl = `${config.endpoint}/${bucket}`;

beforeAll(async () => {
  expect((await admin.fetch(bucketUrl, { method: 'PUT' })).status).toBe(200);
});
afterAll(async () => {
  // Storage removes a bucket only when it is empty.
  const listing = await (await admin.fetch(`${bucketUrl}?list-type=2`)).text();
  for (const [, key] of listing.matchAll(/<Key>([^<]+)<\/Key>/g)) await store.delete(bucket, key as string);
  await admin.fetch(bucketUrl, { method: 'DELETE' });
});

/** `chunks` chunks of 1 MiB, each filled with its own index, produced one at a time. */
const megabytes = (chunks: number) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === chunks) controller.close();
      else controller.enqueue(new Uint8Array(1024 * 1024).fill(sent++));
    },
  });
};
const expectedHash = (chunks: number) => {
  const hash = createHash('sha256');
  for (let i = 0; i < chunks; i++) hash.update(new Uint8Array(1024 * 1024).fill(i));
  return hash.digest('hex');
};
async function read(body: ReadableStream<Uint8Array>) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of body) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, hash: hash.digest('hex') };
}

describe('the object store', () => {
  it('streams an object of unknown length in and out', async () => {
    const key = `${randomUUID()}/${randomUUID()}`;
    await store.put(bucket, key, megabytes(12));
    const object = await store.get(bucket, key);
    expect(object?.size).toBe(12 * 1024 * 1024);
    expect(await read(object!.body)).toEqual({ size: 12 * 1024 * 1024, hash: expectedHash(12) });
  });

  it('streams an object of declared length and copies it inside storage', async () => {
    const from = `quarantine-${randomUUID()}`;
    const to = `clean/${randomUUID()}`;
    await store.put(bucket, from, megabytes(3), { size: 3 * 1024 * 1024 });
    await store.copy({ bucket, key: from }, { bucket, key: to });
    await store.delete(bucket, from);
    expect(await store.get(bucket, from)).toBeNull();
    expect(await read((await store.get(bucket, to))!.body)).toEqual({ size: 3 * 1024 * 1024, hash: expectedHash(3) });
  });

  it('answers null for a missing object, and deleting one succeeds', async () => {
    expect(await store.get(bucket, randomUUID())).toBeNull();
    await expect(store.delete(bucket, randomUUID())).resolves.toBeUndefined();
  });

  it('fails a copy whose source does not exist', async () => {
    const copied = store.copy({ bucket, key: randomUUID() }, { bucket, key: randomUUID() });
    await expect(copied).rejects.toBeInstanceOf(StorageError);
  });

  it('fails with the status only when the keys are wrong', async () => {
    const wrong = createObjectStore({ ...config, secretAccessKey: 'wrong' });
    const error = await wrong.get(bucket, randomUUID()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).status).toBe(403);
    expect((error as StorageError).message).toBe('storage answered 403');
  });

  it('fails without detail when storage cannot be reached', async () => {
    const away = createObjectStore({ ...config, endpoint: 'http://127.0.0.1:1/storage/v1/s3' });
    await expect(away.get(bucket, randomUUID())).rejects.toMatchObject({ code: 'storage_failed', status: null });
  });

  it.each(['../escape', '/absolute', 'a//b', 'name with spaces', 'ñ', ''])('refuses the key %j', async (key) => {
    await expect(store.get(bucket, key)).rejects.toThrow('invalid object key');
  });
});
