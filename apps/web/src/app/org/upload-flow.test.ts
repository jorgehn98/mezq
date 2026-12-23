import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failedElsewhere, runUpload, type UploadItem } from './upload-flow.ts';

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
function server(cancel: () => Response | Promise<Response>, state?: string, failure: { code: string } | null = null, answerIntent: () => Response | Promise<Response> = () => json(201, intent)) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    calls.push(`${init.method} ${path}`);
    if (path === '/api/orgs/lab/documents/uploads') return answerIntent();
    if (path.endsWith('/cancel')) return cancel();
    if (path === '/api/orgs/lab/documents/doc-1') return state === undefined ? json(503, { error: 'internal' }) : json(200, { id: 'doc-1', name: 'x', createdAt: '', updatedAt: '', versions: [{ id: 'ver-1', state, failure }] });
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

  it('says «cancelled», not why the bytes were refused, when that refusal arrives before the cancel’s answer', async () => {
    let answer: (response: Response) => void = () => undefined;
    server(() => new Promise((resolve) => (answer = resolve)));
    const { item, run, xhr } = await started();
    run.cancel();
    xhr.answer(410);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Nothing is said until the server has said what became of the cancel.
    expect(item.status).toBeUndefined();
    answer(new Response(null, { status: 204 }));
    await run.done;
    expect(item.status).toBe('cancelled');
  });

  it('says «cancelled» when only the cancel’s answer was lost and the version says so', async () => {
    server(() => Promise.reject(new TypeError('Failed to fetch')), 'failed', { code: 'upload_cancelled' });
    const { item, run } = await started();
    run.cancel();
    await run.done;
    expect(item.status).toBe('cancelled');
  });

  it('can be asked for again when neither the cancel nor the version’s read answered', async () => {
    let up = false;
    const calls = server(() => (up ? new Response(null, { status: 204 }) : json(503, { error: 'internal' })));
    const { item, run } = await started();
    run.cancel();
    await vi.waitFor(() => expect(calls).toContain('GET /api/orgs/lab/documents/doc-1'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    up = true;
    run.cancel();
    await run.done;
    expect(item.status).toBe('cancelled');
  });

  it('sends nothing once cancelled before the intent answered, whatever the server says to the cancel', async () => {
    let answer: (response: Response) => void = () => undefined;
    server(() => json(503, { error: 'internal' }), undefined, null, () => new Promise((resolve) => (answer = resolve)));
    const item: Partial<UploadItem> = {};
    const run = runUpload('lab', new File(['texto'], 'informe.txt'), undefined, (change) => Object.assign(item, change));
    run.cancel();
    answer(json(201, intent));
    await run.done;
    expect(FakeXhr.last).toBeUndefined();
    expect(item.status).toBe('stopped');
  });

  it('is cut at once by a sign-out', async () => {
    server(() => json(500, {}));
    const { item, run, xhr } = await started();
    run.stop();
    await run.done;
    expect(xhr.aborted).toBe(true);
    expect(item.status).toBe('stopped');
  });
});

describe('an upload that failed', () => {
  const item = (patch: Partial<UploadItem>): UploadItem => ({ key: 1, slug: 'lab', name: 'informe.pdf', sent: 0, total: 1, status: 'failed', ...patch });

  it('is said on every page of its organization but the ones that list it', () => {
    const items = [item({}), item({ name: 'anexo.pdf', target: 'd1' }), item({ name: 'en curso.pdf', status: 'sending' })];
    expect(failedElsewhere(items, '/app/o/lab')).toEqual([{ slug: 'lab', names: ['informe.pdf', 'anexo.pdf'] }]);
    expect(failedElsewhere(items, '/app/o/lab/cases')).toEqual([{ slug: 'lab', names: ['informe.pdf', 'anexo.pdf'] }]);
    expect(failedElsewhere(items, '/app/o/lab/documents')).toEqual([]);
    expect(failedElsewhere(items, '/app/o/lab/documents/d1')).toEqual([{ slug: 'lab', names: ['informe.pdf'] }]);
  });

  it('gives no name outside its organization, one whose address starts the same included', () => {
    for (const path of ['/app/o/norte/documents', '/app/o/lab-2/cases', '/app', '/app/account/password']) expect(failedElsewhere([item({})], path)).toEqual([{ slug: 'lab', names: undefined }]);
  });

  it('is not said again once it was on screen', () => {
    expect(failedElsewhere([item({ seen: true })], '/app/o/lab/cases')).toEqual([]);
  });
});

describe('a file refused before anything is sent', () => {
  it.each([
    ['empty', new File([], 'informe.pdf'), 'file_empty'],
    ['named with a separator', new File(['x'], 'a\\b.pdf'), 'file_name_invalid'],
    ['named with a control character', new File(['x'], 'a\tb.pdf'), 'file_name_invalid'],
    ['of another format', new File(['x'], 'a.exe'), 'unsupported_format'],
    ['with a name too long', new File(['x'], `${'a'.repeat(252)}.pdf`), 'file_name_too_long'],
  ])('says why: %s', async (_, file, code) => {
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    const item: Partial<UploadItem> = {};
    await runUpload('lab', file, undefined, (change) => Object.assign(item, change)).done;
    vi.unstubAllGlobals();
    expect(item).toMatchObject({ status: 'failed', error: { code } });
    expect(fetched).not.toHaveBeenCalled();
  });
});