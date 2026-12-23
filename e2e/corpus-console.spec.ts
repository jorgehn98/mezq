import { POLL_HEADER, type SessionResponse } from '../packages/contracts/src/auth.ts';
import type { CorpusSourceView, CorpusVersionView, ReadyVersion } from '../packages/contracts/src/corpus.ts';
import { expect, test, type Page, type Route } from '@playwright/test';
import { fill } from '../apps/web/src/i18n/index.ts';
import { es as t } from '../apps/web/src/i18n/es.ts';

// The corpus console against Vite's development server, with every API answer coming from the test: a
// version that keeps moving and an upload that fails while the list is read again are moments the real
// pipeline (e1.spec.ts) does not hold still.
test.use({ baseURL: 'http://localhost:5173' });

const c = t.corpus;
const version = (id: string, patch: Partial<CorpusVersionView>): CorpusVersionView => ({
  id: `00000000-0000-4000-8000-00000000000${id}`,
  sourceId: '00000000-0000-4000-8000-0000000000aa',
  edition: `Edición ${id}`,
  language: 'en',
  revision: 1,
  url: 'https://www.ema.europa.eu/en/x',
  draft: false,
  effectiveFrom: '2023-07-26',
  effectiveTo: null,
  stateToday: 'current',
  state: 'awaiting_file',
  receivingUntil: null,
  fileName: null,
  sizeBytes: null,
  sha256: null,
  contentSha256: null,
  chunks: null,
  pagesWithoutText: null,
  rejection: null,
  failure: null,
  retryable: false,
  createdAt: '2026-12-18T10:00:00.000Z',
  ...patch,
});
const moving = version('1', { state: 'indexing', fileName: 'a.pdf', sizeBytes: 1000, sha256: 'a'.repeat(64) });
const source = (versions: CorpusVersionView[]): CorpusSourceView => ({
  id: '00000000-0000-4000-8000-0000000000aa',
  code: 'ich-q9-r1',
  title: 'ICH Q9(R1)',
  publisher: 'ich',
  licence: 'ich-reuse',
  attribution: '© ICH',
  anchorProfile: 'ich-decimal',
  createdAt: '2026-12-18T10:00:00.000Z',
  versions,
});

/** Opens the console as an operator; `extra` answers what the test is about, and the rest is empty. */
async function openConsole(page: Page, versions: () => CorpusVersionView[], extra: (path: string, route: Route) => Promise<unknown> | undefined = () => undefined) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const answer = extra(path, route);
    if (answer) return answer;
    if (path === '/api/auth/session') {
      const now = Date.now();
      const user = { id: '00000000-0000-4000-8000-00000000000a', email: 'olga@example.test', displayName: 'Olga Operadora', locale: 'es' as const };
      const session: SessionResponse = { state: 'active', user, isOperator: true, idleExpiresAt: new Date(now + 15 * 60_000).toISOString(), expiresAt: new Date(now + 12 * 3_600_000).toISOString() };
      return route.fulfill({ json: session });
    }
    if (path === '/api/ops/corpus/sources') return route.fulfill({ json: { items: [source(versions())], total: 1, nextCursor: null } });
    if (path === '/api/ops/corpus/ai-budget') return route.fulfill({ json: { month: '2026-12', limitMicroUsd: null, usedMicroUsd: 0 } });
    return route.fulfill({ json: { items: [], total: 0, nextCursor: null } });
  });
  await page.goto('/app/corpus');
  await expect(page.getByRole('heading', { level: 3, name: 'ICH Q9(R1)' })).toBeVisible({ timeout: 60_000 });
}

const rowOf = (page: Page, edition: string) => page.getByRole('row').filter({ hasText: edition });

test('watching a version move through the pipeline is not activity: the session still ends by inactivity (IDN-D4)', async ({ page }) => {
  const reads: (string | undefined)[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/ops/corpus/sources') reads.push(r.headers()[POLL_HEADER]);
  });
  await openConsole(page, () => [moving]);
  await expect.poll(() => reads.length, { timeout: 15_000 }).toBeGreaterThan(2);
  expect(new Set(reads)).toEqual(new Set(['1']));
});

test('a date that is not one is marked on its own field, in both dialogs', async ({ page }) => {
  await openConsole(page, () => [version('2', {})]);
  const dialog = page.getByRole('dialog');
  const from = dialog.getByLabel(c.effectiveFrom, { exact: true });
  const to = dialog.getByLabel(c.effectiveTo, { exact: true });

  await page.getByRole('button', { name: `${c.changeDates}: ICH Q9(R1) · Edición 2` }).click();
  await to.fill('31-12-2026');
  await dialog.getByLabel(t.app.reason, { exact: true }).fill('Fecha de derogación conocida');
  await dialog.getByRole('button', { name: c.changeDates }).click();
  await expect(to).toHaveAttribute('aria-invalid', 'true');
  await expect(to).toBeFocused();
  await expect(dialog.getByText(c.invalidDay)).toBeVisible();
  await expect(dialog.getByText(c.invalidDates)).toHaveCount(0);
  // An end before the start is still said on the start.
  await to.fill('2020-01-01');
  await dialog.getByRole('button', { name: c.changeDates }).click();
  await expect(from).toBeFocused();
  await expect(dialog.getByText(c.invalidDates)).toBeVisible();
  await expect(dialog.getByText(c.invalidDay)).toHaveCount(0);
  await dialog.getByRole('button', { name: t.app.cancel }).click();

  await page.getByRole('button', { name: `${c.addVersion}: ICH Q9(R1)` }).click();
  await dialog.getByLabel(c.edition, { exact: true }).fill('EU Step 5');
  await dialog.getByLabel(c.url, { exact: true }).fill('https://www.ema.europa.eu/en/x');
  await from.fill('2023-07-26');
  await to.fill('2026-02-30');
  await dialog.getByRole('button', { name: c.addVersion }).click();
  await expect(to).toBeFocused();
  await expect(dialog.getByText(c.invalidDay)).toBeVisible();
});

test('an upload that fails says why, even when the list was read again meanwhile', async ({ page }) => {
  const waiting = version('2', {});
  let second = waiting;
  let cut: (() => void) | undefined;
  await openConsole(page, () => [moving, second], (path, route) => {
    if (!path.endsWith('/file')) return undefined;
    // The server reserves the version before the bytes arrive (CRP-D3).
    second = version('2', { state: 'receiving', receivingUntil: new Date(Date.now() + 15 * 60_000).toISOString() });
    return new Promise<void>((resolve) => (cut = resolve)).then(() => {
      second = waiting;
      return route.fulfill({ status: 503, json: { error: 'storage_unavailable' } });
    });
  });
  const row = rowOf(page, 'Edición 2');
  const file = { name: 'q9.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7') };
  const picker = page.getByLabel(fill(c.uploadPdfOf, { name: 'ICH Q9(R1) · Edición 2' }));
  await picker.setInputFiles(file);
  // The other version is moving, so the list is read again and this one shows as being received.
  await expect(row.getByText(c.states.receiving, { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: c.uploadPdf })).toHaveCount(0);
  cut?.();
  await expect(row.getByText(t.apiErrors.storage_unavailable)).toBeVisible();
  await expect(row.getByRole('button', { name: c.uploadPdf })).toBeEnabled();
  await expect(row.getByText(t.apiErrors.storage_unavailable)).toBeVisible();
  // A new attempt starts clean.
  await picker.setInputFiles(file);
  await expect(row.getByText(t.apiErrors.storage_unavailable)).toHaveCount(0);
});

test('the release picker tells the languages of an edition apart', async ({ page }) => {
  const ready = (id: string, language: 'en' | 'es'): ReadyVersion => ({ id, sourceCode: 'dir-2001-83', sourceTitle: 'Directiva 2001/83/CE', edition: 'Consolidada 2025', language, revision: 1, stateToday: 'current' });
  const items = [ready('00000000-0000-4000-8000-0000000000e1', 'en'), ready('00000000-0000-4000-8000-0000000000e2', 'es')];
  await openConsole(page, () => [version('2', {})], (path, route) => (path === '/api/ops/corpus/ready-versions' ? route.fulfill({ json: { items } }) : undefined));
  await page.getByRole('button', { name: c.buildRelease }).click();
  for (const language of ['en', 'es'] as const) await expect(page.getByRole('dialog').getByRole('checkbox', { name: c.languages[language] })).toHaveCount(1);
});