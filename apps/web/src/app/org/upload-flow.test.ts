import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runUpload, type UploadItem } from './upload-flow.ts';

// The cancellation of an upload against a server that answers it each way (DOC-D2). The bytes go by
// XMLHttpRequest and the commands by fetch, both simulated: the test decides when each answers.

/** The PUT of the bytes: sent at once, answered when the test says. */
class FakeXhr {
  static last: FakeXhr | undefined;
  upload: { onprogress?: unknown } = {};
  status = 0;
  responseText = '';
  aborted = false;
  sent = false;
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  open() {}
  setRequestHeader() {}
  send() {
    this.sent = true;
    FakeXhr.last = this;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  answer(status: number) {
    this.status = status;
    this.onload?.();
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const intent = { documentId: 'doc-1', versionId: 'ver-1', uploadUrl: '/api/orgs/lab/documents/uploads/ver-1' };

/** The server: the intent always succeeds; the cancel command and the version's read answer as given. */
function server(cancel: () => Response | Promise<Response>, state?: string) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    calls.push(`${init.method} ${path}`);
    if (path === '/api/orgs/lab/documents/uploads') return json(201, intent);
    if (path.endsWith('/cancel')) return cancel();
    if (path === '/api/orgs/lab/documents/doc-1') return json(200, { id: 'doc-1', name: 'x', createdAt: '', updatedAt: '', versions: [{ id: 'ver-1', state }] });
    throw new Error(`unexpected ${path}`);
  });
  return calls;
}

/** Starts an upload and waits until its bytes are on their way; the item gathers what it reports. */
async function started() {
  const item: Partial<UploadItem> = {};
  const run = runUpload('lab', new File(['texto'], 'informe.txt', { type: 'text/plain' }), undefined, (change) => Object.assign(item, change));
  await vi.waitFor(() => expect(FakeXhr.last?.sent).toBe(true));
  return { item, run, xhr: FakeXhr.last as FakeXhr };
}

describe('cancelling an upload', () => {
  beforeEach(() => {
    FakeXhr.last = undefined;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('says «cancelled» once the server confirms it, and closes the connection', async () => {
    const calls = server(() => new Response(null, { status: 204 }));
    const { item, run, xhr } = await started();
    run.cancel();
    await run.done;
    expect(calls).toContain('POST /api/orgs/lab/documents/uploads/ver-1/cancel');
    expect(xhr.aborted).toBe(true);
    expect(item.status).toBe('cancelled');
  });

  it('goes on when the server already accepted the bytes (409), and ends as the upload really did', async () => {
    // The PUT was accepted, but its answer is still on its way when the user cancels.
    server(() => json(409, { error: 'conflict' }));
    const { item, run, xhr } = await started();
    run.cancel();
    await vi.waitFor(() => expect(item.status).toBeUndefined());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(xhr.aborted).toBe(false);
    xhr.answer(200);
    await run.done;
    expect(item).toMatchObject({ status: 'sent', versionId: 'ver-1' });
  });

  it('reads the version when the cancel goes unanswered, and goes on if its bytes already arrived', async () => {
    const calls = server(() => Promise.reject(new TypeError('Failed to fetch')), 'scanning');
    const { item, run, xhr } = await started();
    run.cancel();
    await vi.waitFor(() => expect(calls).toContain('GET /api/orgs/lab/documents/doc-1'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(xhr.aborted).toBe(false);
    xhr.answer(200);
    await run.done;
    expect(item.status).toBe('sent');
  });

  it('reads the version when the cancel goes unanswered, and stops the bytes still on their way without saying «cancelled»', async () => {
    server(() => Promise.reject(new TypeError('Failed to fetch')), 'receiving');
    const { item, run, xhr } = await started();
    run.cancel();
    await run.done;
    expect(xhr.aborted).toBe(true);
    expect(item.status).toBe('stopped');
  });
});