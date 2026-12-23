import { AwsClient } from 'aws4fetch';

/**
 * Object storage through the S3 protocol of Supabase Storage (decision 0014), signed with dedicated
 * S3 access keys that live only in the server's environment. The browser never reaches it: uploads
 * and downloads pass through the server, which decides what each user may see.
 */
export interface StorageConfig {
  /** The S3 endpoint, e.g. https://<project>.storage.supabase.co/storage/v1/s3. */
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Longest a deletion may take (default DELETE_TIMEOUT_MS). */
  deleteTimeoutMs?: number;
}

/**
 * A deletion's own deadline: a job's failure handler deletes while the queue holds the job's row in an
 * idle transaction, which the database ends after 60 s (kernel__role_limits, reconcileFailures). A
 * third of it, so the handler's own queries fit too; one that deletes twice does both at once.
 */
const DELETE_TIMEOUT_MS = 20_000;

/** A failure talking to storage. Carries the HTTP status only: S3 error bodies can quote keys. */
export class StorageError extends Error {
  readonly code = 'storage_failed';
  readonly status: number | null;

  constructor(status: number | null) {
    super(status === null ? 'storage request failed' : `storage answered ${status}`);
    this.name = 'StorageError';
    this.status = status;
  }
}

export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  /** Bytes, from Content-Length; null when storage did not send it. */
  size: number | null;
}

export interface ObjectStore {
  /**
   * Stores `body` at `bucket/key`, streaming it when it is a stream, and replaces any object there.
   * Pass `size` when it is known; without it the body goes out chunked.
   */
  put(bucket: string, key: string, body: ReadableStream<Uint8Array> | Uint8Array, options?: { size?: number; signal?: AbortSignal }): Promise<void>;
  /**
   * The object as a stream, or null when it does not exist. Whoever opens it reads it or cancels it:
   * abandoned, it keeps its connection open.
   */
  get(bucket: string, key: string, options?: { signal?: AbortSignal }): Promise<StoredObject | null>;
  /** Copies inside storage, without the bytes passing through the server. */
  copy(from: { bucket: string; key: string }, to: { bucket: string; key: string }, options?: { signal?: AbortSignal }): Promise<void>;
  /** Removes the object; removing one that does not exist succeeds. Fails after 20 s without an answer. */
  delete(bucket: string, key: string, options?: { signal?: AbortSignal }): Promise<void>;
}

// Names are built by the cores from identifiers (`<orgId>/<versionId>`), never from a file name:
// limiting them to these characters keeps signing and paths free of encoding cases.
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

function path(bucket: string, key: string): string {
  if (!BUCKET.test(bucket)) throw new TypeError('invalid bucket name');
  if (!KEY.test(key) || key.length > 512) throw new TypeError('invalid object key');
  return `/${bucket}/${key}`;
}

export function createObjectStore(config: StorageConfig): ObjectStore {
  const endpoint = config.endpoint.replace(/\/+$/, '');
  // No retries here: a streamed body cannot be sent twice, and the jobs that call storage retry.
  const client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, region: config.region, service: 's3', retries: 0 });
  const send = async (target: string, init: RequestInit): Promise<Response> => {
    // Signed without the signal, which goes to fetch itself: a signal given to `new Request()` (what
    // aws4fetch's own fetch does) is followed only weakly, so an AbortSignal.timeout() that nothing
    // else holds can be garbage-collected and its deadline never fires (storage.test.ts).
    const { signal, ...unsigned } = init;
    try {
      return await fetch(await client.sign(endpoint + target, unsigned), { signal });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new StorageError(null);
    }
  };
  const drop = (res: Response) => res.body?.cancel().catch(() => undefined);

  return {
    async put(bucket, key, body, options = {}) {
      const target = path(bucket, key);
      const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
      if (options.size !== undefined) headers['content-length'] = String(options.size);
      // fetch reports a failing body as its own network error: keep the source's error to pass it on.
      let failed: { error: unknown } | undefined;
      const reader = body instanceof Uint8Array ? undefined : body.getReader();
      const watched = !reader
        ? body
        : new ReadableStream<Uint8Array>({
            async pull(controller) {
              let chunk: Awaited<ReturnType<typeof reader.read>>;
              try {
                chunk = await reader.read();
              } catch (error) {
                failed = { error };
                throw error;
              }
              if (chunk.done) controller.close();
              else controller.enqueue(chunk.value);
            },
            cancel: (reason) => reader.cancel(reason),
          });
      let res: Response;
      try {
        res = await send(target, { method: 'PUT', body: watched, headers, signal: options.signal, duplex: 'half' });
      } catch (error) {
        throw failed ? failed.error : error;
      } finally {
        // The caller's stream is usable again however the upload ended.
        reader?.releaseLock();
      }
      await drop(res);
      if (!res.ok) throw new StorageError(res.status);
    },

    async get(bucket, key, options = {}) {
      const res = await send(path(bucket, key), { method: 'GET', signal: options.signal });
      if (res.status === 404) {
        await drop(res);
        return null;
      }
      if (!res.ok || !res.body) {
        await drop(res);
        throw new StorageError(res.status);
      }
      const length = res.headers.get('content-length');
      // fetch cancels the body of a Response that is garbage-collected while nobody reads it, and it then
      // ends as an empty one would, with no error (storage.test.ts). Piped, it is being read from here on.
      return { body: res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>()), size: length === null ? null : Number(length) };
    },

    async copy(from, to, options = {}) {
      const res = await send(path(to.bucket, to.key), {
        method: 'PUT',
        headers: { 'x-amz-copy-source': path(from.bucket, from.key) },
        signal: options.signal,
      });
      // S3 may answer a failed copy with 200 and an <Error> body: only a CopyObjectResult counts.
      let text: string;
      try {
        text = await res.text();
      } catch (error) {
        if (options.signal?.aborted) throw error;
        throw new StorageError(null);
      }
      if (!res.ok || !text.includes('<CopyObjectResult')) throw new StorageError(res.ok ? 502 : res.status);
    },

    async delete(bucket, key, options = {}) {
      const target = path(bucket, key);
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), config.deleteTimeoutMs ?? DELETE_TIMEOUT_MS);
      try {
        const res = await send(target, { method: 'DELETE', signal: AbortSignal.any([deadline.signal, ...(options.signal ? [options.signal] : [])]) });
        await drop(res);
        if (!res.ok && res.status !== 404) throw new StorageError(res.status);
      } catch (error) {
        if (deadline.signal.aborted) throw new StorageError(null);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
