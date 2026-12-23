import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { en } from '../apps/web/src/i18n/en.ts';
import { es } from '../apps/web/src/i18n/es.ts';
import { guidelinePdf } from '../apps/server/src/cores/corpus/testing.ts';
import { EICAR } from '../apps/server/src/kernel/testing/zip.ts';
import { capture, code, enrollTotp, expectFitsPhone, expectSessionCookie, grantOperator, mailedLink, newPage, PASSWORD, signIn, watchConsole } from './support.ts';

// Stage E1 end to end (T09): the operator creates an organization and invites its administrator,
// who invites a reviewer; five failed sign-ins lock the reviewer, the administrator unlocks them,
// and the audit trail shows it and exports it. Around that flow: a failed sign-out, two accounts in
// two tabs, the account's language, the inactivity warning, a password change and the operator's
// account commands. Every page is checked for console errors.

const ORIGIN = 'http://localhost:3000';
const run = Date.now().toString(36);
const NEW_PASSWORD = 'otra frase de paso larga 2';
const slug = `e2e-${run}`;
const orgName = `Laboratorios E2E ${run}`;
const people = {
  operator: { email: `op-${run}@e2e.mezq.test`, name: 'Olga Operadora' },
  admin: { email: `admin-${run}@e2e.mezq.test`, name: 'Ana Admin' },
  reviewer: { email: `reviewer-${run}@e2e.mezq.test`, name: 'Rita Revisora' },
};
const t = es;
/** A catalog text with its {placeholders} filled, as the app's fill() does (which needs React to load). */
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
const json = (status: number, error: string) => ({ status, contentType: 'application/json', body: JSON.stringify({ error }) });


/** The skip link moves focus to the content without touching the address or the page's state. */
async function skipToContent(page: Page) {
  const url = page.url();
  await page.locator('body').focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: t.common.skipToContent })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  expect(page.url()).toBe(url);
}

async function acceptAsNewUser(page: Page, email: string, name: string) {
  await page.goto(await mailedLink(email, '/app/invite'));
  await expect(page.getByRole('heading', { name: t.auth.invite.title })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await skipToContent(page);
  // The invitation is still there after the skip link: its token was not a fragment to replace.
  await expect(page.getByText(email)).toBeVisible();
  await capture(page, `invite-${name.split(' ')[0]?.toLowerCase()}`);
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page.getByLabel(t.auth.invite.password, { exact: true }).fill(PASSWORD);
  await page.getByLabel(t.auth.invite.repeat, { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: t.auth.invite.create }).click();
  // The invitation proved the mailbox (IDN-D14): enrollment starts at once.
  await enrollTotp(page, email);
  await expect(page).toHaveURL(new RegExp(`/app/o/${slug}$`));
  await expect(page.getByRole('heading', { level: 1, name: t.app.myWork.title })).toBeVisible();
}

async function openUserMenu(page: Page, messages = t) {
  await page.getByRole('button', { name: messages.app.user.menu }).first().click();
}

test('E1 and E2: operator, administrator and reviewer, budget, documents, lockout and unlock, audit and export', async ({ browser }) => {
  const operator = await newPage(browser);
  const admin = await newPage(browser);
  const reviewer = await newPage(browser);
  const twoTabs = await browser.newContext();

  await test.step('the operator chooses a password from the recovery mail', async () => {
    await grantOperator(people.operator.email, people.operator.name, ORIGIN);
    const { page } = operator;
    await page.goto(await mailedLink(people.operator.email, '/app/recover'));
    await expect(page.getByRole('heading', { name: t.auth.recover.confirmTitle })).toBeVisible();
    // The token leaves the address bar as soon as the page has read it, and the skip link keeps it.
    await expect(page).toHaveURL(/\/app\/recover$/);
    await skipToContent(page);
    await capture(page, 'recover-confirm');
    await page.getByLabel(t.auth.recover.password, { exact: true }).fill(PASSWORD);
    await page.getByLabel(t.auth.recover.repeat, { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t.auth.recover.submit }).click();
    await expect(page.getByText(t.auth.recover.done)).toBeVisible();
  });

  await test.step('the operator signs in, proves the mailbox and enrolls TOTP', async () => {
    const { page, context } = operator;
    await page.goto('/app/login');
    // A submit with errors takes focus to the first invalid field.
    await page.getByRole('button', { name: t.auth.signIn.submit }).click();
    await expect(page.getByLabel(t.auth.signIn.email, { exact: true })).toBeFocused();
    await page.getByLabel(t.auth.signIn.email, { exact: true }).fill(people.operator.email);
    await page.getByLabel(t.auth.signIn.password, { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t.auth.signIn.submit }).click();
    // Without a proven mailbox the page asks for the mailed link (IDN-D14).
    await expect(page.getByRole('heading', { name: t.auth.enroll.proofTitle })).toBeVisible();
    await capture(page, 'enroll-proof');
    await page.goto(await mailedLink(people.operator.email, '/app/enroll'));
    await capture(page, 'enroll-qr');
    await enrollTotp(page, people.operator.email);
    await expect(page).toHaveURL(/\/app\/ops$/);
    await expectSessionCookie(context);
  });

  await test.step('the operator creates an organization and invites its administrator', async () => {
    const { page } = operator;
    await expect(page.getByRole('heading', { level: 1, name: t.ops.title })).toBeVisible();
    await page.getByLabel(t.ops.name, { exact: true }).fill(orgName);
    await page.getByLabel(t.ops.slug, { exact: true }).fill(slug);
    await page.getByRole('button', { name: t.ops.create }).click();
    await expect(page.getByRole('heading', { level: 1, name: orgName })).toBeVisible();
    await page.getByLabel(t.app.invitations.name, { exact: true }).fill(people.admin.name);
    await page.getByLabel(t.app.invitations.email, { exact: true }).fill(people.admin.email);
    await page.getByRole('button', { name: t.ops.invite }).click();
    await expect(page.getByRole('status').filter({ hasText: people.admin.email })).toBeVisible();
    await page.getByRole('link', { name: t.ops.back }).click();
    await page.getByLabel(t.ops.search, { exact: true }).fill(slug);
    await page.getByRole('button', { name: t.app.filter }).click();
    await expect(page.getByRole('link', { name: orgName })).toBeVisible();
    await expect(page.getByRole('row')).toHaveCount(2);
    await capture(page, 'ops-organizations');
  });

  await test.step('the administrator accepts, enrolls TOTP and invites a reviewer', async () => {
    const { page, context } = admin;
    await acceptAsNewUser(page, people.admin.email, people.admin.name);
    await expectSessionCookie(context);
    await capture(page, 'my-work');
    await page.getByRole('link', { name: t.app.nav.invitations }).first().click();
    await page.getByLabel(t.app.invitations.name, { exact: true }).fill(people.reviewer.name);
    await page.getByLabel(t.app.invitations.email, { exact: true }).fill(people.reviewer.email);
    await page.getByLabel(t.app.roles.qa_reviewer, { exact: true }).check();
    await page.getByRole('button', { name: t.app.invitations.send }).click();
    await expect(page.getByRole('status').filter({ hasText: people.reviewer.email })).toBeVisible();
    await expect(page.getByRole('cell').filter({ hasText: people.reviewer.email })).toBeVisible();
    await capture(page, 'invitations');
    await expectFitsPhone(page);
  });

  await test.step('the operator only reads the invitations of an organization that has its administrator (ORG-D8)', async () => {
    const { page } = operator;
    await page.getByRole('link', { name: orgName }).click();
    await expect(page.getByText(t.ops.invitationsReadOnly)).toBeVisible();
    await expect(page.getByRole('cell').filter({ hasText: people.admin.email })).toBeVisible();
    await expect(page.getByRole('button', { name: new RegExp(`^(${t.app.invitations.resend}|${t.app.invitations.revoke})`) })).toHaveCount(0);
    // The operator sees the administrator's account status: unlocking is offered for a locked account only.
    await expect(page.getByRole('button', { name: `${t.ops.resetMfa}: ${people.admin.name}` })).toBeVisible();
    await expect(page.getByRole('button', { name: `${t.ops.unlock}: ${people.admin.name}` })).toHaveCount(0);
    await capture(page, 'ops-organization');
  });

  await test.step('the operator changes the organization’s AI budget with a reason (AI-D4)', async () => {
    const { page } = operator;
    const budget = page.locator('section', { has: page.getByRole('heading', { name: t.ops.budgetTitle }) });
    // Born with the default of 50 USD.
    await expect(budget.getByText('50,00 US$')).toBeVisible();
    await budget.getByRole('button', { name: t.ops.changeBudget }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.ops.budgetAmount, { exact: true }).fill('75,5');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Piloto ampliado a dos plantas');
    await capture(page, 'ops-budget-dialog');
    await dialog.getByRole('button', { name: t.ops.changeBudget }).click();
    await expect(page.getByText(t.ops.budgetChanged)).toBeVisible();
    await expect(budget.getByText('75,50 US$')).toBeVisible();
  });

  await test.step('the operator loads a corpus source and builds a release, which waits for its vectors and regression (CRP-D3, CRP-D6)', async () => {
    const { page } = operator;
    const c = t.corpus;
    const title = `ICH Q9(R1) sintética ${run}`;
    await page.getByRole('link', { name: t.app.nav.corpus }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: c.title })).toBeVisible();
    const form = page.locator('section', { has: page.getByRole('heading', { name: c.newSource }) });
    await form.getByLabel(c.code, { exact: true }).fill(`e2e-q9-${run}`);
    await form.getByLabel(c.sourceTitle, { exact: true }).fill(title);
    await form.getByLabel(c.publisher, { exact: true }).selectOption('ich');
    await form.getByLabel(c.attribution, { exact: true }).fill('© ICH (texto sintético de pruebas)');
    await form.getByLabel(c.anchorProfile, { exact: true }).selectOption('ich-decimal');
    await form.getByRole('button', { name: c.createSource }).click();
    await expect(page.getByText(c.sourceCreated)).toBeVisible();

    await page.getByRole('button', { name: `${c.addVersion}: ${title}` }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(c.edition, { exact: true }).fill('EU Step 5');
    await dialog.getByLabel(c.url, { exact: true }).fill('https://www.ema.europa.eu/en/ich-q9-quality-risk-management-scientific-guideline');
    await dialog.getByLabel(c.effectiveFrom, { exact: true }).fill('2023-07-26');
    await capture(page, 'corpus-version-dialog');
    await dialog.getByRole('button', { name: c.addVersion }).click();
    await expect(page.getByText(c.versionCreated)).toBeVisible();

    // The PDF the operator downloaded (here a synthetic one) goes through quarantine, clamd, the
    // structural check and extraction; without an OpenRouter key its indexing fails visibly.
    await page.getByLabel(fill(c.uploadPdfOf, { name: `${title} · EU Step 5` })).setInputFiles({ name: 'ICH_Q9_R1_Step5.pdf', mimeType: 'application/pdf', buffer: guidelinePdf() });
    await expect(page.getByText(c.uploaded)).toBeVisible();
    // Inside this run's source: the database may hold other sources with an «EU Step 5» version.
    const row = page.getByRole('region', { name: title, exact: true }).getByRole('row').filter({ hasText: 'EU Step 5' });
    await expect(row.getByText(t.app.documents.failures.indexing_unavailable)).toBeVisible({ timeout: 90_000 });
    await expect(row.getByText(fill(c.chunks.other, { count: 4 }))).toBeVisible();
    await expect(row.getByText(c.regulatory.current)).toBeVisible();
    await capture(page, 'corpus');
    await expectFitsPhone(page);

    await page.getByRole('button', { name: c.buildRelease }).click();
    await page.getByRole('dialog').getByRole('checkbox', { name: title }).check();
    const built = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/corpus/releases'));
    await page.getByRole('dialog').getByRole('button', { name: c.buildRelease }).click();
    const { id: releaseId } = (await (await built).json()) as { id: string };
    await expect(page.getByText(c.releaseCreated)).toBeVisible();
    // By its id: until the list is read again, its first release is one the database already held.
    await page.locator(`a[href="/app/corpus/releases/${releaseId}"]`).click();
    await expect(page.getByText(c.blockers.regression_missing)).toBeVisible();
    await expect(page.getByText(c.blockers.embeddings_missing)).toBeVisible();
    await expect(page.getByRole('button', { name: c.activate })).toBeDisabled();
    await page.getByRole('button', { name: c.runRegression }).click();
    // Its vectors are missing: a regression without them would not measure what evaluations search (CRP-D6).
    // The answer to the click: the list of what blocks the release already held the same sentence.
    await expect(page.getByRole('alert').filter({ hasText: t.apiErrors.embeddings_missing })).toBeVisible();
    await capture(page, 'corpus-release');
  });
  await test.step('the reviewer accepts and sees no administration', async () => {
    const { page } = reviewer;
    await acceptAsNewUser(page, people.reviewer.email, people.reviewer.name);
    await expect(page.getByRole('link', { name: t.app.nav.members })).toHaveCount(0);
    // Review uploads to the library (DOC-D7): a clean file, followed to its state, downloaded; a
    // scanned PDF, which has no text (requires OCR); and EICAR, refused with its reason. The list says
    // where each upload ended. This server has no OpenRouter key: the clean file's text is extracted
    // and its indexing fails visibly, with «Retry» (DOC-D9).
    await page.getByRole('link', { name: t.app.nav.documents }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: t.app.documents.title })).toBeVisible();
    await expect(page.getByRole('heading', { name: t.app.documents.emptyTitle })).toBeVisible();
    await capture(page, 'documents-empty');
    const picker = page.locator('input[type=file]');
    await picker.setInputFiles({ name: 'SOP-QA-012 Gestión de desviaciones.txt', mimeType: 'text/plain', buffer: Buffer.from('SOP-QA-012\nGestión de desviaciones: registro, evaluación del impacto y CAPA.\n') });
    const uploads = page.locator('section', { has: page.getByRole('heading', { name: t.app.documents.uploadsTitle }) });
    await expect(uploads.getByRole('status').getByText(t.app.documents.states.failed)).toBeVisible({ timeout: 60_000 });
    const clean = page.getByRole('row').filter({ hasText: 'SOP-QA-012' });
    await expect(clean.getByText(t.app.documents.states.failed)).toBeVisible();
    await expect(clean.getByText(t.app.documents.failures.indexing_unavailable)).toBeVisible();
    await picker.setInputFiles({ name: 'Registro escaneado.pdf', mimeType: 'application/pdf', buffer: readFileSync(new URL('../apps/server/src/cores/knowledge/testing/fixtures/scanned.pdf', import.meta.url)) });
    const scanned = page.getByRole('row').filter({ hasText: 'Registro escaneado.pdf' });
    await expect(scanned.getByText(t.app.documents.states.requires_ocr)).toBeVisible({ timeout: 60_000 });
    await expect(scanned.getByText(t.app.documents.notes.requires_ocr)).toBeVisible();
    await picker.setInputFiles({ name: 'eicar.txt', mimeType: 'text/plain', buffer: Buffer.from(EICAR) });
    const rejected = page.getByRole('row').filter({ hasText: 'eicar.txt' });
    await expect(rejected.getByText(t.app.documents.states.rejected)).toBeVisible({ timeout: 60_000 });
    await expect(rejected.getByText('Eicar-Test-Signature')).toBeVisible();
    await capture(page, 'documents');
    await expectFitsPhone(page);

    // An upload the list does not show, whose state cannot be read (simulated over HTTP): nothing is
    // said of it but that, with a retry, until it is read.
    const documents = `/api/orgs/${slug}/documents`;
    const ghost = '00000000-0000-4000-8000-000000000001';
    await page.route(`**${documents}/uploads`, (route) => route.fulfill({ status: 201, json: { documentId: ghost, versionId: ghost, uploadUrl: `${documents}/uploads/${ghost}`, expiresAt: '2099-01-01T00:00:00.000Z' } }));
    await page.route(`**${documents}/uploads/${ghost}`, (route) => route.fulfill({ status: 204 }));
    await page.route(`**${documents}/${ghost}`, (route) => route.fulfill({ status: 503, json: { error: 'internal' } }));
    await picker.setInputFiles({ name: 'Anexo.txt', mimeType: 'text/plain', buffer: Buffer.from('Anexo') });
    const ghostRow = uploads.getByRole('listitem').filter({ hasText: 'Anexo.txt' });
    await expect(ghostRow.getByRole('alert')).toContainText(t.app.documents.stateFailed);
    await expect(ghostRow.getByText(/cuarentena/)).toHaveCount(0);
    await page.unroute(`**${documents}/${ghost}`);
    // Read again, it is not there: the alert stays, never a state.
    await ghostRow.getByRole('button', { name: t.app.retry }).click();
    await expect(ghostRow.getByRole('alert')).toContainText(t.app.documents.stateFailed);
    await page.unroute(`**${documents}/uploads`);
    await page.unroute(`**${documents}/uploads/${ghost}`);
    await ghostRow.getByRole('button', { name: `${t.app.documents.dismiss}: Anexo.txt` }).click();

    // A failure seen here is not announced again on the next page, not even for the instant it is drawn.
    await picker.setInputFiles({ name: 'Vacío.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) });
    await expect(uploads.getByRole('alert')).toContainText(t.apiErrors.file_empty);
    await page.evaluate(() => {
      const said: string[] = [];
      (window as unknown as { said: string[] }).said = said;
      new MutationObserver((changes) => {
        for (const node of changes.flatMap((c) => [...c.addedNodes])) if (node instanceof Element && (node.matches('[role=alert]') || node.querySelector('[role=alert]'))) said.push(node.textContent ?? '');
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.getByRole('link', { name: t.app.nav.cases }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: t.app.cases.title })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { said: string[] }).said)).toEqual([]);

    // Changing the password would cut an upload on its way (simulated over HTTP): it asks before sending anything.
    await page.getByRole('link', { name: t.app.nav.documents }).first().click();
    await page.route(`**${documents}/uploads`, (route) => route.fulfill({ status: 201, json: { documentId: ghost, versionId: ghost, uploadUrl: `${documents}/uploads/${ghost}`, expiresAt: '2099-01-01T00:00:00.000Z' } }));
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    await page.route(`**${documents}/uploads/${ghost}`, async (route) => {
      await slow;
      await route.fulfill({ status: 503, json: { error: 'uploads_busy' } });
    });
    let changes = 0;
    await page.route('**/api/auth/password', (route) => {
      changes += 1;
      return route.fulfill({ status: 401, json: { error: 'invalid_credentials' } });
    });
    await picker.setInputFiles({ name: 'Lento.txt', mimeType: 'text/plain', buffer: Buffer.from('Lento') });
    await expect(uploads.getByRole('button', { name: `${t.app.documents.cancelUpload}: Lento.txt` })).toBeVisible();
    await openUserMenu(page);
    await page.getByRole('menuitem', { name: t.app.user.password }).click();
    await page.getByLabel(t.app.account.current, { exact: true }).fill(PASSWORD);
    for (const field of [t.app.account.password, t.app.account.repeat]) await page.getByLabel(field, { exact: true }).fill('otra frase de paso larga 2');
    await page.getByLabel(t.app.account.code, { exact: true }).fill('123456');
    const change = page.locator('#main').getByRole('button', { name: t.app.account.submit });
    await change.click();
    const ask = page.getByRole('dialog');
    await expect(ask.getByText(t.app.account.uploadsCut)).toBeVisible();
    await capture(page, 'password-uploads', { window: true });
    await ask.getByRole('button', { name: t.app.unsaved.keepUploading }).click();
    await expect(ask).toHaveCount(0);
    expect(changes).toBe(0);
    await change.click();
    await ask.getByRole('button', { name: t.app.account.submit }).click();
    await expect(page.getByText(t.app.account.invalid)).toBeVisible();
    expect(changes).toBe(1);
    await page.unroute('**/api/auth/password');
    // It fails while the user is on a page of no organization: said without the file's name, with the way to its library.
    answer();
    const elsewhere = page.getByRole('alert').filter({ hasText: t.app.documents.failedInAnother });
    await expect(elsewhere).toBeVisible();
    await expect(page.getByText('Lento.txt')).toHaveCount(0);
    await elsewhere.getByRole('link', { name: t.app.documents.seeInAnother }).click();
    await expect(uploads.getByRole('alert')).toContainText('Lento.txt');
    await expect(elsewhere).toHaveCount(0);
    await page.unroute(`**${documents}/uploads`);
    await page.unroute(`**${documents}/uploads/${ghost}`);

    await rejected.getByRole('link', { name: 'eicar.txt' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'eicar.txt' })).toBeVisible();
    // Quarantine is never downloadable.
    await expect(page.getByRole('button', { name: new RegExp(`^${t.app.documents.download}`) })).toHaveCount(0);
    await capture(page, 'document-rejected');
    await page.locator('#main').getByRole('link', { name: t.app.documents.back }).click();
    await clean.getByRole('link', { name: /SOP-QA-012/ }).click();
    await expect(page.getByText(t.app.documents.sha256, { exact: true })).toBeVisible();
    await expect(page.getByText(t.app.documents.failures.indexing_unavailable)).toBeVisible();
    await expect(page.getByRole('button', { name: new RegExp(`^${t.app.documents.retry}`) })).toBeVisible();
    await capture(page, 'document');
    const file = page.waitForEvent('download');
    await page.getByRole('button', { name: `${t.app.documents.download}: SOP-QA-012 Gestión de desviaciones.txt` }).click();
    expect((await file).suggestedFilename()).toBe('SOP-QA-012 Gestión de desviaciones.txt');    await openUserMenu(page);
    await page.getByRole('menuitem', { name: t.app.user.signOut }).click();
    await expect(page.getByText(t.auth.signIn.signedOut)).toBeVisible();
    await capture(page, 'login');
  });

  await test.step('administration sees no documents (Annex 11), and reads the organization’s AI usage', async () => {
    const { page } = admin;
    await page.goto(`/app/o/${slug}`);
    await expect(page.getByRole('heading', { level: 1, name: t.app.myWork.title })).toBeVisible();
    await expect(page.getByRole('link', { name: t.app.nav.documents })).toHaveCount(0);
    await page.goto(`/app/o/${slug}/documents`);
    await expect(page.getByRole('heading', { name: t.app.pageError.forbiddenTitle })).toBeVisible();
    await page.getByRole('link', { name: t.app.nav.aiUsage }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: t.app.aiUsage.title })).toBeVisible();
    // The limit the operator set; nothing used yet.
    await expect(page.locator('dl > div', { hasText: t.app.aiUsage.limit }).getByText('75,50 US$')).toBeVisible();
    await expect(page.locator('dl > div', { hasText: t.app.aiUsage.used }).getByText('0,00 US$')).toBeVisible();
    await capture(page, 'ai-usage');
  });
  await test.step('five failed sign-ins lock the reviewer', async () => {
    const { page } = reviewer;
    let refused = 0;
    while (refused < 5) {
      const answer = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
      await page.getByLabel(t.auth.signIn.email, { exact: true }).fill(people.reviewer.email);
      await page.getByLabel(t.auth.signIn.password, { exact: true }).fill('not the password 123');
      await page.getByRole('button', { name: t.auth.signIn.submit }).click();
      const response = await answer;
      if (response.status() === 401) refused += 1;
      else if (response.status() === 429) await new Promise((r) => setTimeout(r, Number(response.headers()['retry-after'] ?? '1') * 1000 + 250));
      else throw new Error(`unexpected login answer ${response.status()}`);
    }
    await expect(page.getByRole('alert')).toHaveText(t.auth.signIn.invalid);
  });

  await test.step('the administrator sees the lock, unlocks the account with a reason and downloads the report', async () => {
    const { page } = admin;
    await page.getByRole('link', { name: t.app.nav.members }).first().click();
    const row = page.getByRole('row').filter({ hasText: people.reviewer.email });
    await expect(row.getByText(t.app.members.accountStatus.locked)).toBeVisible();
    await capture(page, 'members-locked');
    await expectFitsPhone(page);
    await row.getByRole('button', { name: `${t.app.actions}: ${people.reviewer.name}` }).click();
    await page.getByRole('menuitem', { name: t.app.members.unlock }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Confirmado por teléfono con la persona');
    await capture(page, 'unlock-dialog');
    // Right after the lock, the ban sync may hold the account (IDN-D5): the dialog says so
    // (409, "another operation") and the administrator tries again a moment later.
    await expect(async () => {
      await dialog.getByRole('button', { name: t.app.members.unlock }).click();
      await expect(page.getByText(t.app.members.done)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    // The account is active again (its membership always was): no lock left on the row.
    await expect(row.getByText(t.app.members.accountStatus.locked)).toHaveCount(0);
    await expect(row.getByText(t.app.members.accountStatus.active, { exact: true })).toHaveCount(2);
    const report = page.waitForEvent('download');
    await page.getByRole('button', { name: t.app.members.report }).click();
    expect((await report).suggestedFilename()).toBe(`users-and-roles-${slug}.csv`);
  });

  await test.step('the unlocked reviewer signs in, saves English to the account, and a failed sign-out stays on screen', async () => {
    const { page, context } = reviewer;
    await signIn(page, people.reviewer.email, PASSWORD, true);
    await expect(page).toHaveURL(new RegExp(`/app/o/${slug}$`));
    await expectSessionCookie(context);
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/auth/me') && r.request().method() === 'PATCH');
    await openUserMenu(page);
    await page.getByRole('menuitemradio', { name: 'English' }).click();
    expect((await saved).status()).toBe(204);
    // A language choice leaves the menu open; Escape closes it.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: en.app.myWork.title })).toBeVisible();

    await page.route('**/api/auth/logout', (route) => route.fulfill(json(503, 'internal')));
    await openUserMenu(page, en);
    await page.getByRole('menuitem', { name: en.app.user.signOut }).click();
    await expect(page.getByRole('alert')).toContainText(en.app.user.signOutFailed);
    await expect(page).toHaveURL(new RegExp(`/app/o/${slug}$`));
    await page.unroute('**/api/auth/logout');
    await page.getByRole('button', { name: en.app.retry }).click();
    await expect(page.getByText(en.auth.signIn.signedOut)).toBeVisible();
  });

  await test.step('the audit trail reads as actions and people, and exports within its limit', async () => {
    const { page } = admin;
    await page.getByRole('link', { name: t.app.nav.audit }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: t.app.audit.title })).toBeVisible();
    const unlockLabel = t.app.audit.actions['organizations.membership.account_unlocked'];
    const trail = page.locator('main ol');
    await expect(trail.getByText(unlockLabel)).toBeVisible();
    // The unlocked account is named, not shown as an id. Its access events reach this trail through a
    // job (ORG-D7), after those of the database suite still queued on the stack (17 s behind several
    // hundred, decision 0004), and the page does not refresh itself.
    await expect(async () => {
      await page.reload();
      await expect(trail.getByText(`${t.app.audit.objectTypes.user} · ${people.reviewer.name}`).first()).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 60_000 });
    await page.getByLabel(t.app.audit.action, { exact: true }).selectOption({ label: t.app.audit.actions['organizations.invitation.created'] });
    await page.getByRole('button', { name: t.app.filter }).click();
    await expect(trail.getByText(unlockLabel)).toHaveCount(0);
    await expect(trail.getByText(t.app.audit.actions['organizations.invitation.created'], { exact: true })).toHaveCount(2);
    // "Who" is found by searching the members, not picked from a fixed list.
    await page.getByLabel(t.app.audit.personSearch, { exact: true }).fill('Ana');
    const person = page.getByLabel(t.app.audit.person, { exact: true });
    await expect(person.getByRole('option', { name: new RegExp(people.admin.name) })).toHaveCount(1);
    await expect(person.getByRole('option', { name: new RegExp(people.reviewer.name) })).toHaveCount(0);
    await person.selectOption({ label: `${people.admin.name} · ${people.admin.email}` });
    await page.getByRole('button', { name: t.app.filter }).click();
    await expect(trail.getByText(t.app.audit.actions['organizations.invitation.created'], { exact: true })).toHaveCount(1);
    await capture(page, 'audit');
    await expectFitsPhone(page);
    // "From" after "To": the error is on the dates.
    await page.getByLabel(t.app.audit.from, { exact: true }).fill('2026-12-18T10:00');
    await page.getByLabel(t.app.audit.to, { exact: true }).fill('2026-12-17T10:00');
    await page.getByRole('button', { name: t.app.filter }).click();
    await expect(page.getByLabel(t.app.audit.from, { exact: true })).toBeFocused();
    await expect(page.getByText(t.app.audit.invalidDates)).toHaveCount(2);
    await expect(page.getByText(t.app.audit.invalidObjectId)).toHaveCount(0);
    await capture(page, 'audit-dates-error');
    await page.getByLabel(t.app.audit.from, { exact: true }).fill('');
    await page.getByLabel(t.app.audit.to, { exact: true }).fill('');

    // Over 10 000 events: refused here, before asking.
    await page.getByLabel(t.app.audit.fromSeq, { exact: true }).fill('1');
    await page.getByLabel(t.app.audit.toSeq, { exact: true }).fill('20000');
    await page.getByRole('button', { name: t.app.audit.download }).click();
    await expect(page.getByText(t.app.audit.tooLarge)).toBeVisible();
    // The failed submit moves focus to the first invalid field in the next frame; wait for it.
    await expect(page.getByLabel(t.app.audit.fromSeq, { exact: true })).toBeFocused();
    // A refused export stays on the page.
    await page.getByLabel(t.app.audit.toSeq, { exact: true }).fill('');
    await page.route('**/audit/export**', (route) => route.fulfill(json(503, 'internal')));
    await page.getByRole('button', { name: t.app.audit.download }).click();
    await expect(page.getByRole('alert')).toContainText(t.app.downloadFailed);
    await expect(page.getByRole('heading', { level: 1, name: t.app.audit.title })).toBeVisible();
    await capture(page, 'audit-export-error');
    await page.unroute('**/audit/export**');
    const exported = page.waitForEvent('download');
    await page.getByRole('button', { name: t.app.audit.download }).click();
    expect((await exported).suggestedFilename()).toMatch(new RegExp(`^audit-${slug}-1-\\d+\\.csv$`));
  });

  await test.step('two tabs, two accounts: nothing cached for one is shown to the other, and the app speaks the account language', async () => {
    // A login form left open in one tab while the administrator signs in in another.
    const context = twoTabs;
    const second = await context.newPage();
    const first = await context.newPage();
    const errors = [...[first, second].map(watchConsole)];
    await second.goto('/app/login');
    await expect(second.getByRole('heading', { level: 1, name: t.auth.signIn.title })).toBeVisible();
    await signIn(first, people.admin.email);
    await expect(first).toHaveURL(new RegExp(`/app/o/${slug}$`));
    await first.getByRole('link', { name: t.app.nav.members }).first().click();
    await expect(first.getByRole('cell', { name: people.reviewer.email })).toBeVisible();
    // The administrator starts a password change and types secrets into it.
    await openUserMenu(first);
    await first.getByRole('menuitem', { name: t.app.user.password }).click();
    await first.getByLabel(t.app.account.current, { exact: true }).fill('lo que la administradora escribió');
    await first.getByLabel(t.app.account.password, { exact: true }).fill(NEW_PASSWORD);
    await first.getByLabel(t.app.account.code, { exact: true }).fill('123456');

    // The same browser now signs the reviewer in from the form left open: the cookie, and so the
    // first tab's session, is no longer the administrator's from the password step on.
    await second.getByLabel(t.auth.signIn.email, { exact: true }).fill(people.reviewer.email);
    await second.getByLabel(t.auth.signIn.password, { exact: true }).fill(PASSWORD);
    await second.getByRole('button', { name: t.auth.signIn.submit }).click();
    await expect(second.getByRole('heading', { name: t.auth.verify.title })).toBeVisible();
    // Before the TOTP is done, the first tab has already left the administrator's form and data.
    await expect(first).toHaveURL(/\/app\/verify$/);
    await expect(first.getByLabel(t.app.account.current, { exact: true })).toHaveCount(0);
    await expect(first.getByRole('cell', { name: people.reviewer.email })).toHaveCount(0);

    await second.getByLabel(t.auth.verify.code, { exact: true }).fill(await code(people.reviewer.email));
    await second.getByRole('button', { name: t.auth.verify.submit }).click();
    await expect(second).toHaveURL(new RegExp(`/app/o/${slug}$`));
    // The reviewer saved English to the account: this browser had Spanish, and the app switches.
    await expect(second.getByRole('heading', { level: 1, name: en.app.myWork.title })).toBeVisible();
    // The first tab follows to where it was, as the reviewer: an empty form, nothing of what was typed.
    await expect(first).toHaveURL(/\/app\/account\/password$/);
    await expect(first.getByLabel(en.app.account.current, { exact: true })).toHaveValue('');
    await expect(first.getByLabel(en.app.account.password, { exact: true })).toHaveValue('');
    await expect(first.getByLabel(en.app.account.code, { exact: true })).toHaveValue('');
    // Back in its history, the administrator's member list is not shown to the reviewer either.
    await first.goBack();
    await expect(first).toHaveURL(new RegExp(`/app/o/${slug}/members$`));
    await expect(first.getByRole('heading', { level: 1, name: en.app.pageError.forbiddenTitle })).toBeVisible();
    await expect(first.getByRole('cell', { name: people.reviewer.email })).toHaveCount(0);
    await expect(first.getByRole('link', { name: new RegExp(`^(${t.app.nav.members}|${en.app.nav.members})$`) })).toHaveCount(0);
    expect(errors.flat()).toEqual([]);
    await Promise.all([first.close(), second.close()]);
  });

  await test.step('the inactivity warning stays open while background reads run, and says when keeping the session fails', async () => {
    // Playwright's clock is the whole context's: this runs in a context of its own, the reviewer's.
    const page = await twoTabs.newPage();
    const errors = watchConsole(page);
    let polls = 0;
    // The server says how long is left (IDN-D4): its answers are the real ones, with 90 seconds to go.
    const poll = (url: URL) => url.pathname === '/api/auth/session';
    await page.route(poll, async (route) => {
      if (route.request().headers()['x-mezq-poll'] !== '1') return route.continue();
      polls += 1;
      const real = await route.fetch();
      return route.fulfill({ response: real, json: { ...((await real.json()) as object), idleLeftMs: 90_000 } });
    });
    await page.clock.install();
    await page.goto(`/app/o/${slug}`);
    await expect(page.getByRole('heading', { level: 1, name: en.app.myWork.title, includeHidden: true })).toBeVisible();
    expect(polls).toBeGreaterThan(0);
    const dialog = page.getByRole('dialog', { name: en.app.idle.title });
    await expect(dialog).toBeVisible();
    // Count every time a dialog leaves the page: none may while the warning is due.
    await page.evaluate(() => {
      const w = window as unknown as { removedDialogs: number };
      w.removedDialogs = 0;
      new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.removedNodes) if (node instanceof Element && (node.matches('[role="dialog"]') || node.querySelector('[role="dialog"]'))) w.removedDialogs += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
    const before = polls;
    // Twenty seconds: past the re-read of the deadline every fifteen while the warning is open.
    for (let second = 0; second < 20; second += 1) {
      await page.clock.runFor(1000);
      await expect(dialog).toBeVisible();
    }
    await expect.poll(() => polls).toBeGreaterThan(before);
    expect(await page.evaluate(() => (window as unknown as { removedDialogs: number }).removedDialogs)).toBe(0);
    await capture(page, 'idle-warning');

    const refusal = '**/api/auth/session';
    await page.route(refusal, (route) => (route.request().headers()['x-mezq-poll'] === '1' ? route.fallback() : route.fulfill(json(503, 'internal'))));
    await dialog.getByRole('button', { name: en.app.idle.stay }).click();
    await expect(dialog.getByText(en.app.idle.stayFailed)).toBeVisible();
    await page.unroute(refusal);
    await page.unroute(poll);
    const stay = page.waitForRequest((r) => r.url().endsWith('/api/auth/session') && r.headers()['x-mezq-poll'] === undefined);
    await dialog.getByRole('button', { name: en.app.idle.stay }).click();
    await stay;
    expect(errors).toEqual([]);
    await twoTabs.close();
  });

  await test.step('a session that cannot be read is an error, not a sign-out; the login skips an open session', async () => {
    const page = await operator.context.newPage();
    const errors = watchConsole(page);
    await page.route('**/api/auth/session', (route) => route.fulfill(json(500, 'internal')));
    await page.goto('/app/ops');
    await expect(page.getByRole('heading', { level: 1, name: t.errors.errorTitle })).toBeVisible();
    await expect(page).toHaveURL(/\/app\/ops$/);
    await capture(page, 'session-error');
    await page.unroute('**/api/auth/session');
    await page.goto('/app/login');
    await expect(page).toHaveURL(/\/app\/ops$/);
    expect(errors).toEqual([]);
    await page.close();
  });

  await test.step('the operator changes the password, signs in with the new one and resets an administrator\'s MFA', async () => {
    const { page } = operator;
    await page.goto('/app/ops');
    await openUserMenu(page);
    await page.getByRole('menuitem', { name: t.app.user.password }).click();
    await expect(page.getByRole('heading', { level: 1, name: t.app.account.title })).toBeVisible();
    await page.getByLabel(t.app.account.current, { exact: true }).fill(PASSWORD);
    await page.getByLabel(t.app.account.password, { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel(t.app.account.repeat, { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel(t.app.account.code, { exact: true }).fill(await code(people.operator.email));
    await capture(page, 'change-password');
    await page.getByRole('button', { name: t.app.account.submit }).click();
    await expect(page.getByText(t.auth.signIn.passwordChanged)).toBeVisible();
    await signIn(page, people.operator.email, NEW_PASSWORD);
    await expect(page).toHaveURL(/\/app\/ops$/);

    await page.getByLabel(t.ops.search, { exact: true }).fill(slug);
    await page.getByRole('button', { name: t.app.filter }).click();
    await page.getByRole('link', { name: orgName }).click();
    await page.getByRole('button', { name: `${t.ops.resetMfa}: ${people.admin.name}` }).click();
    await page.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('TOTP perdido, petición confirmada');
    await page.getByRole('dialog').getByRole('button', { name: t.ops.resetMfa }).click();
    await expect(page.getByText(t.ops.mfaWasReset)).toBeVisible();
  });

  await test.step('two tabs enrolling: none tries before the mailbox is proved, and a new code in one drops the other’s', async () => {
    const context = await browser.newContext();
    const [first, second] = [await context.newPage(), await context.newPage()];
    const errors = [first, second].map(watchConsole);
    const counter = (page: Page, path: string) => {
      const seen = { count: 0 };
      page.on('request', (r) => {
        if (r.url().endsWith(path)) seen.count += 1;
      });
      return seen;
    };
    const firstEnrollments = counter(first, '/api/auth/mfa/enroll');
    const firstProofs = counter(first, '/api/auth/mfa/proof');
    const secondEnrollments = counter(second, '/api/auth/mfa/enroll');
    // After the reset, the administrator's sign-in asks again for the mailed link (IDN-D14), and the
    // page knows it from the session: it does not try an enrollment that would be refused.
    await first.goto('/app/login');
    await first.getByLabel(t.auth.signIn.email, { exact: true }).fill(people.admin.email);
    await first.getByLabel(t.auth.signIn.password, { exact: true }).fill(PASSWORD);
    await first.getByRole('button', { name: t.auth.signIn.submit }).click();
    await expect(first.getByRole('heading', { name: t.auth.enroll.proofTitle })).toBeVisible();
    expect(firstEnrollments.count).toBe(0);

    // The first tab opens the mailed link; its proof answer is held back.
    let openProof = () => {};
    const proofHeld = new Promise<void>((resolve) => {
      openProof = resolve;
    });
    await first.route('**/api/auth/mfa/proof', async (route) => {
      await proofHeld;
      await route.continue();
    });
    const proofAsked = first.waitForRequest((r) => r.url().endsWith('/api/auth/mfa/proof'));
    await first.goto(await mailedLink(people.admin.email, '/app/enroll'));
    await proofAsked;

    // Meanwhile a second tab, without the proof, asks for the link too, and enrolls nothing.
    await second.goto('/app/enroll');
    await expect(second.getByRole('heading', { name: t.auth.enroll.proofTitle })).toBeVisible();
    expect(secondEnrollments.count).toBe(0);

    // The proof arrives: the first tab enrolls once, with its proof spent.
    openProof();
    await expect(first.getByRole('img', { name: t.auth.enroll.qrAlt })).toBeVisible();
    await first.unroute('**/api/auth/mfa/proof');
    expect(firstProofs.count).toBe(1);
    expect(firstEnrollments.count).toBe(1);

    // With the mailbox proved, the second tab waits for the lock the first holds; a new code there
    // drops the QR code and key the first one shows.
    await second.goto('/app/enroll');
    await expect(second.getByText(t.auth.enroll.otherTab)).toBeVisible();
    expect(secondEnrollments.count).toBe(0);
    await second.getByRole('button', { name: t.auth.enroll.newCode }).click();
    await expect(second.getByRole('img', { name: t.auth.enroll.qrAlt })).toBeVisible();
    await expect(first.getByRole('img', { name: t.auth.enroll.qrAlt })).toHaveCount(0);
    await expect(first.locator('code')).toHaveCount(0);
    await expect(first.getByText(t.auth.enroll.replaced)).toBeVisible();
    await capture(first, 'enroll-replaced');

    // Two tabs opened at once: one enrolls, the other offers a new code (the lock, not a race).
    await Promise.all([first.close(), second.close()]);
    const [third, fourth] = [await context.newPage(), await context.newPage()];
    errors.push(...[third, fourth].map(watchConsole));
    let started = 0;
    for (const page of [third, fourth])
      page.on('request', (r) => {
        if (r.url().endsWith('/api/auth/mfa/enroll')) started += 1;
      });
    await Promise.all([third.goto('/app/enroll'), fourth.goto('/app/enroll')]);
    const qr = (page: Page) => page.getByRole('img', { name: t.auth.enroll.qrAlt });
    await expect.poll(async () => (await qr(third).count()) + (await qr(fourth).count())).toBe(1);
    const [enrolled, waiting] = (await qr(third).count()) === 1 ? [third, fourth] : [fourth, third];
    await expect(waiting.getByText(t.auth.enroll.otherTab)).toBeVisible();
    expect(started).toBe(1);

    await enrollTotp(enrolled, people.admin.email);
    await expect(enrolled).toHaveURL(new RegExp(`/app/o/${slug}$`));
    await expect(waiting).toHaveURL(new RegExp(`/app/o/${slug}$`));
    expect(errors.flat()).toEqual([]);
    await context.close();
  });

  for (const { page, errors } of [operator, admin, reviewer]) {
    await page.close();
    expect(errors).toEqual([]);
  }
});

test('no page logs a hydration or any other error, the 404 of a missing English path included', async ({ page }) => {
  const errors = watchConsole(page);
  await page.goto('/en/does-not-exist');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await capture(page, 'not-found');
  for (const path of ['/es/no-existe', '/es', '/en', '/app/login', '/app/recover']) {
    await page.goto(path);
    await expect(page.locator('h1')).toBeVisible();
  }
  // The app's language is a stored preference; the SPA fallback is Spanish, and hydration must match it first.
  await page.evaluate(() => localStorage.setItem('mezq.locale', 'en'));
  await page.goto('/app/login');
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Mezq' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(errors).toEqual([]);
});
