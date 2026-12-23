import { randomUUID } from 'node:crypto';
import type { CorpusReleases, CorpusSources } from '@mezq/contracts/corpus';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TEST_BUDGET } from '../cores/ai/testing/db.ts';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { guidelinePdf } from '../cores/corpus/testing.ts';
import { holdOperatorEnd } from '../cores/identity/testing.ts';
import { blockedBy } from '../kernel/testing/db.ts';
import { pdf } from '../kernel/testing/uploads.ts';
import { browser, enrolledUser, harness, ORIGIN, type Browser } from './auth-testing.ts';
import { operator } from './org-testing.ts';

// The corpus console over HTTP on the local stack (CRP-D1, CRP-D3): only an operator gets in, bodies
// are validated with the contracts, the PDF's PUT is the only binary body and is counted and sniffed,
// and every command lands on the platform stream with the operator and the request's IP. The
// pipeline's jobs and releases' activation are the core's tests (corpus.db.test.ts): no worker here;
// the end-to-end run walks the release routes.

vi.setConfig({ testTimeout: 60_000 });
const h = harness({ jobs: 'organizations', corpus: {} });
afterAll(() => h.end());

const IP = '192.0.2.7';
/**
 * The PDF's PUT. The corpus takes one upload at a time across the whole platform (CRP-D3), and the
 * core's tests hold uploads in other files meanwhile: a busy answer is waited out (at most 30 s).
 */
async function put(b: Browser, path: string, body: Uint8Array, headers: Record<string, string> = {}) {
  for (let tries = 0; ; tries++) {
    const res = await h.app.request(path, {
      method: 'PUT',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-real-ip': IP, 'content-type': 'application/octet-stream', cookie: `__Host-mezq_sid=${b.cookie}`, ...headers },
      body,
    });
    if (res.status !== 429 || tries >= 300) return res;
    await new Promise((r) => setTimeout(r, 100));
  }
}
const source = (code: string) => ({ code, title: 'ICH Q9(R1) synthetic', publisher: 'ich', licence: 'ich-reuse', attribution: '© ICH', anchorProfile: 'ich-decimal' });
const version = { edition: 'EU Step 5', language: 'en', url: 'https://www.ema.europa.eu/en/q9.pdf', draft: false, effectiveFrom: '2023-07-26', effectiveTo: null };

describe('the corpus console', () => {
  it('lets only an operator in', async () => {
    const someone = await enrolledUser(h);
    expect(await someone.browser.call('GET', '/api/ops/corpus/sources')).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect(await someone.browser.call('POST', '/api/ops/corpus/sources', source(`q9-${randomUUID().slice(0, 8)}`))).toMatchObject({ status: 403 });
    expect((await browser(h.app).call('GET', '/api/ops/corpus/sources')).status).toBe(401);
  });

  it('shows the platform’s AI budget and changes it with a reason, on the platform stream (AI-D4)', async () => {
    const op = await operator(h);
    // The value every database test raises the platform's budget to, so no test races this one (PLATFORM_TEST_BUDGET).
    expect((await op.browser.call('POST', '/api/ops/corpus/ai-budget', { monthlyLimitUsd: '1000' })).status).toBe(400);
    expect(await op.browser.call('POST', '/api/ops/corpus/ai-budget', { monthlyLimitUsd: '1000', reason: 'Carga del corpus de V1' }, { 'x-real-ip': IP })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect((await op.browser.call('GET', '/api/ops/corpus/ai-budget')).body?.limitMicroUsd).toBe(PLATFORM_TEST_BUDGET);
    expect((await platformEventsAbout(op.id)).filter((e) => e.action === 'ai.budget.changed').map((e) => [e.object_id, e.reason, e.actor_role, e.ip])).toEqual([['platform', 'Carga del corpus de V1', 'operator', IP]]);
  });

  it('does not change the platform’s budget for an operator whose role goes meanwhile', async () => {
    const op = await operator(h);
    const held = await holdOperatorEnd(op.id);
    const changing = op.browser.call('POST', '/api/ops/corpus/ai-budget', { monthlyLimitUsd: '1', reason: 'x' });
    await blockedBy(held.pid);
    await held.end();
    expect(await changing).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect((await platformEventsAbout(op.id)).filter((e) => e.action === 'ai.budget.changed')).toEqual([]);
  });

  it('creates a source and a version, takes its PDF once, and audits each step with the operator and the IP', async () => {
    const op = await operator(h);
    const code = `q9-${randomUUID().slice(0, 8)}`;
    // A licence of another publisher, a host that is not an official source, or a final version without its start.
    expect((await op.browser.call('POST', '/api/ops/corpus/sources', { ...source(code), licence: 'cc-by-4.0' })).status).toBe(400);
    const created = await op.browser.call('POST', '/api/ops/corpus/sources', source(code), { 'x-real-ip': IP });
    expect(created.status).toBe(201);
    const sourceId = created.body?.id as string;
    expect(await op.browser.call('POST', '/api/ops/corpus/sources', source(code))).toMatchObject({ status: 409, body: { error: 'code_taken' } });
    expect((await op.browser.call('POST', `/api/ops/corpus/sources/${sourceId}/versions`, { ...version, url: 'https://picscheme.org/pi041.pdf' })).status).toBe(400);
    expect((await op.browser.call('POST', `/api/ops/corpus/sources/${sourceId}/versions`, { ...version, effectiveFrom: null })).status).toBe(400);
    expect((await op.browser.call('POST', `/api/ops/corpus/sources/${randomUUID()}/versions`, version)).status).toBe(404);
    const v = await op.browser.call('POST', `/api/ops/corpus/sources/${sourceId}/versions`, version);
    expect(v.status).toBe(201);
    const versionId = v.body?.id as string;

    const path = `/api/ops/corpus/versions/${versionId}/file?fileName=${encodeURIComponent('ICH Q9 (R1).pdf')}`;
    // JSON on the binary path, and binary on any other path, are refused before the routes.
    expect((await op.browser.call('PUT', path, {})).status).toBe(415);
    expect((await put(op.browser, `/api/ops/corpus/sources/${sourceId}/versions`, guidelinePdf())).status).toBe(415);
    expect((await put(op.browser, `/api/ops/corpus/versions/${versionId}/file`, guidelinePdf())).status).toBe(400);
    expect(await (await put(op.browser, path, Buffer.from('4.3 Risk Assessment'))).json()).toEqual({ error: 'unsupported_format' });
    expect((await put(op.browser, path, guidelinePdf(), { 'content-length': String(50 * 1024 * 1024 + 1) })).status).toBe(413);
    const bytes = guidelinePdf();
    const res = await put(op.browser, path, bytes);
    expect([res.status, await res.json()]).toEqual([200, { status: 'done' }]);
    expect(await (await put(op.browser, path, pdf())).json()).toEqual({ error: 'conflict' });

    // The first page holds this run's source: the newest come first.
    const listed = await op.browser.call('GET', '/api/ops/corpus/sources?limit=100');
    expect((listed.body as CorpusSources).items.find((s) => s.id === sourceId)).toMatchObject({
      code,
      licence: 'ich-reuse',
      versions: [{ id: versionId, state: 'scanning', fileName: 'ICH Q9 (R1).pdf', sizeBytes: bytes.length, stateToday: 'current', effectiveFrom: '2023-07-26' }],
    });
    // The console's lists come a page at a time, with a total and a cursor.
    const first = (await op.browser.call('GET', '/api/ops/corpus/sources?limit=1')).body as CorpusSources;
    expect(first.items).toHaveLength(1);
    expect(first.total).toBeGreaterThanOrEqual(1);
    expect((await op.browser.call('GET', '/api/ops/corpus/sources?limit=101')).status).toBe(400);
    expect((await op.browser.call('GET', '/api/ops/corpus/releases?cursor=no')).status).toBe(400);
    const releases = (await op.browser.call('GET', '/api/ops/corpus/releases?limit=5')).body as CorpusReleases;
    expect([Array.isArray(releases.items), typeof releases.total]).toEqual([true, 'number']);
    expect(Array.isArray((await op.browser.call('GET', '/api/ops/corpus/alerts')).body?.items)).toBe(true);
    expect(Array.isArray((await op.browser.call('GET', '/api/ops/corpus/ready-versions')).body?.items)).toBe(true);
    // Not yet extracted: no release of it.
    expect(await op.browser.call('POST', '/api/ops/corpus/releases', { versionIds: [versionId] })).toMatchObject({ status: 409, body: { error: 'not_ready' } });
    expect((await op.browser.call('GET', `/api/ops/corpus/releases/${randomUUID()}`)).status).toBe(404);
    expect((await op.browser.call('POST', `/api/ops/corpus/releases/${randomUUID()}/activate`, {})).status).toBe(400);
    expect(await op.browser.call('POST', `/api/ops/corpus/versions/${versionId}/retry`, {})).toMatchObject({ status: 409, body: { error: 'not_retryable' } });
    // A date correction needs its reason.
    expect((await op.browser.call('POST', `/api/ops/corpus/versions/${versionId}/dates`, { draft: true, effectiveFrom: null, effectiveTo: null })).status).toBe(400);
    expect(await op.browser.call('POST', `/api/ops/corpus/versions/${versionId}/dates`, { draft: true, effectiveFrom: null, effectiveTo: null, reason: 'Aún en consulta' })).toMatchObject({ status: 200, body: { status: 'done' } });

    expect((await platformEventsAbout(sourceId)).map((e) => [e.action, e.actor_role, e.actor_user_id, e.ip])).toEqual([['corpus.source.created', 'operator', op.id, IP]]);
    const events = await platformEventsAbout(versionId);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['corpus.version.created', 'operator'],
      ['corpus.version.uploaded', 'operator'],
      ['corpus.version.dates_changed', 'operator'],
    ]);
    expect(events[2]).toMatchObject({ reason: 'Aún en consulta', old_values: { draft: false, effective_from: '2023-07-26' }, new_values: { draft: true, effective_from: null } });
  });
});