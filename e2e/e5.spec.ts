import { writeFile } from 'node:fs/promises';
import type { CaseAssignee } from '../packages/contracts/src/cases.ts';
import type { EvaluationDetail } from '../packages/contracts/src/evaluations.ts';
import type { ReportView } from '../packages/contracts/src/exports.ts';
import type { DecisionView, ReviewSummary, ReviewTabView } from '../packages/contracts/src/reviews.ts';
import { signatureDeclaration, signatureMeaningText } from '../packages/contracts/src/signatures.ts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { WITHOUT_EFFECTIVENESS } from '../apps/server/src/cores/cases/rules/fixtures.ts';
import { addVersion } from '../apps/server/src/cores/documents/testing.ts';
import { openPool, urls } from '../apps/server/src/kernel/testing/db.ts';
import { en } from '../apps/web/src/i18n/en.ts';
import { es } from '../apps/web/src/i18n/es.ts';
import { capture, code, enrollTotp, grantOperator, mailedLink, newPage, PASSWORD, signIn } from './support.ts';

// Stage E5 end to end (T30): the «Revisión» tab of an evaluated case. A decision on the first
// evaluation makes «Evaluate with AI» warn (conservatively when the review cannot be read), and a new
// evaluation supersedes that QA review, which stays visible; what was being written on it, a manual
// finding included, stays on screen until the reviewer moves on. The reviewer decides every finding and
// proposal (accept, reject with a comment, correct, a downgraded claim and a proposal), a second
// session deciding a card meanwhile makes the first one's draft a conflict instead of overwriting it,
// writes a manual finding with a verified quote (an invented one is refused), and signs the
// submission with password and TOTP; the approver, whose account speaks English, returns it with a
// reason; the reviewer changes a decision and signs again; the approver signs the approval. The ES
// and EN reports render on the server's worker and download as PDFs whose text (pdf.js) holds the
// reference, both signatures and a statement. A wrong password keeps the dialog open with a generic
// refusal. Reopening with a reason makes revision 2 and leaves the approval and its reports as
// history, still downloadable; a returned submission keeps its signature visible. Losing the role while
// reading drops everything of the review from the page. The evaluation is seeded (cores/evaluations/testing.ts, EVL-D9): this
// server has no OpenRouter key. Every page is checked for console errors (CSP included).

const ORIGIN = 'http://localhost:3000';
const run = Date.now().toString(36);
const slug = `e5-${run}`;
const orgName = `Laboratorios E5 ${run}`;
const people = {
  operator: { email: `op5-${run}@e2e.mezq.test`, name: 'Olga Operadora' },
  admin: { email: `admin5-${run}@e2e.mezq.test`, name: 'Adela Admin' },
  reviewer: { email: `reviewer5-${run}@e2e.mezq.test`, name: 'Rita Revisora' },
  approver: { email: `approver5-${run}@e2e.mezq.test`, name: 'Abel Aprobador' },
  auditor: { email: `auditor5-${run}@e2e.mezq.test`, name: 'Aurora Auditora' },
};
const t = es;
const r = t.app.review;
const w = en.app.review;
const content = WITHOUT_EFFECTIVENESS;
const REPORT = `Registro de desviación E5 ${run}.txt`;
/** What seedEvaluation states and cites, in Spanish (cores/evaluations/testing.ts). */
const SEEDED = {
  supported: 'La descripción del suceso sitúa el defecto antes de la liberación del lote.',
  downgraded: 'El impacto en otros lotes no está descartado.',
  missing: 'El registro de desviación no recoge la verificación de las cajas retenidas.',
  capa: 'La CAPA no muestra la evaluación del impacto en otros lotes que pide la SOP.',
  documentQuote: 'se detectan cajas con el lote ilegible en la línea 2',
};
const CORRECTED = 'La CAPA no documenta la evaluación del impacto en los lotes anteriores.';
const MANUAL = 'Falta la verificación de las cajas retenidas en el registro de lote.';
const SHOTS = process.env.MEZQ_E2E_SCREENSHOTS;
/** Each language named in itself, as the «Report» panel names it (LOCALE_NAMES). */
const NAMES = { es: 'Español', en: 'English' } as const;
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
/** seedEvaluation and the PDF's text, loaded when the test runs: their imports stay out of this program's type check (see e4.spec.ts). */
type Seed = (appUrl: string, input: { organizationId: string; caseId: string; revisionId: string; userId: string; state: 'completed' }) => Promise<{ evaluationId: string }>;
const SEED_MODULE = '../apps/server/src/cores/evaluations/testing.ts';
const tamperEvaluation = async (table: 'findings', id: string, set: string) => ((await import(SEED_MODULE)) as { tamperEvaluation: (table: 'findings', id: string, set: string) => Promise<void> }).tamperEvaluation(table, id, set);
const seedEvaluation: Seed = async (appUrl, input) => ((await import(SEED_MODULE)) as { seedEvaluation: Seed }).seedEvaluation(appUrl, input);
type PdfText = (bytes: Uint8Array) => Promise<{ pages: string[] }>;
const PDF_MODULE = '../apps/server/src/cores/exports/pdf/testing.ts';
const pdfText: PdfText = async (bytes) => ((await import(PDF_MODULE)) as { pdfText: PdfText }).pdfText(bytes);
const post = (page: Page, path: string, data: unknown) => page.request.post(path, { data, headers: { origin: ORIGIN } });

/** Accepts the mailed invitation as a new account, enrolls TOTP and lands in the organization. */
async function acceptInvitation(page: Page, email: string, name: string) {
  await page.goto(await mailedLink(email, '/app/invite'));
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page.getByLabel(t.auth.invite.password, { exact: true }).fill(PASSWORD);
  await page.getByLabel(t.auth.invite.repeat, { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: t.auth.invite.create }).click();
  await enrollTotp(page, email);
  await expect(page).toHaveURL(new RegExp(`/app/o/${slug}$`));
}

/** The only step outside the app for a lost role: another administrator would change it; here the membership's roles are set on the local stack. */
async function setRoles(userId: string, roles: string[]) {
  const pool = openPool(urls.admin, 1);
  try {
    await pool.query('update organizations.memberships set roles = $3 where organization_id = $1 and user_id = $2', [await organizationId(), userId, roles]);
  } finally {
    await pool.end();
  }
}

async function organizationId(): Promise<string> {
  const pool = openPool(urls.admin, 1);
  try {
    const { rows } = await pool.query<{ id: string }>('select id from organizations.organizations where slug = $1', [slug]);
    return rows[0]?.id as string;
  } finally {
    await pool.end();
  }
}

/** The decision card of a target, by a text only it shows. */
const card = (page: Page, text: string) => page.locator('li', { hasText: text }).filter({ has: page.getByRole('button', { name: /Guardar decisión|Save decision|Cambiar decisión|Change decision/ }) }).first();
/** Decides a card: the option, the comment and, for a correction, its statement or value; done once the card shows `shown`, read again. */
async function decideOn(item: Locator, option: string, shown: string, extra: { comment?: string; statement?: string; value?: string } = {}) {
  await item.getByLabel(option, { exact: true }).check();
  if (extra.statement) await item.getByLabel(r.correctedStatement, { exact: true }).fill(extra.statement);
  if (extra.value) await item.getByLabel(r.correctedValue, { exact: true }).selectOption(extra.value);
  if (extra.comment) await item.getByLabel(r.comment, { exact: true }).fill(extra.comment);
  await item.getByRole('button', { name: r.save }).click();
  await expect(item.getByText(fill(r.decision, { decision: shown }))).toBeVisible();
}
/** The view's one live region. */
const announced = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });
/** Downloads by clicking `button`, saves the file and returns its bytes. */
async function downloadFrom(page: Page, button: Locator, name: string): Promise<Uint8Array> {
  const pending = page.waitForEvent('download');
  await button.click();
  const file = await pending;
  const path = await file.path();
  const bytes = new Uint8Array(await (await import('node:fs/promises')).readFile(path));
  if (SHOTS) await writeFile(`${SHOTS}/${name}`, bytes);
  expect(file.suggestedFilename()).toMatch(/^DEV-0001-r1-(revision-qa-es|qa-review-en)\.pdf$/);
  return bytes;
}

test.use({ actionTimeout: 30_000 });

test('E5: deciding, signing, returning, approving, the reports and reopening an approved QA review, in Spanish and English', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const operator = await newPage(browser);
  const admin = await newPage(browser);
  const reviewer = await newPage(browser);
  const approver = await newPage(browser);
  const auditor = await newPage(browser);
  let orgId = '';
  let caseId = '';
  let revisionId = '';
  let reviewerId = '';
  let tab = '';

  await test.step('the operator creates the organization; its administrator invites review, approval and audit', async () => {
    const { page } = operator;
    await grantOperator(people.operator.email, people.operator.name, ORIGIN);
    await page.goto(await mailedLink(people.operator.email, '/app/recover'));
    await page.getByLabel(t.auth.recover.password, { exact: true }).fill(PASSWORD);
    await page.getByLabel(t.auth.recover.repeat, { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t.auth.recover.submit }).click();
    await expect(page.getByText(t.auth.recover.done)).toBeVisible();
    await page.goto('/app/login');
    await page.getByLabel(t.auth.signIn.email, { exact: true }).fill(people.operator.email);
    await page.getByLabel(t.auth.signIn.password, { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t.auth.signIn.submit }).click();
    await expect(page.getByRole('heading', { name: t.auth.enroll.proofTitle })).toBeVisible();
    await page.goto(await mailedLink(people.operator.email, '/app/enroll'));
    await enrollTotp(page, people.operator.email);
    await expect(page).toHaveURL(/\/app\/ops$/);
    await page.getByLabel(t.ops.name, { exact: true }).fill(orgName);
    await page.getByLabel(t.ops.slug, { exact: true }).fill(slug);
    await page.getByRole('button', { name: t.ops.create }).click();
    await expect(page.getByRole('heading', { level: 1, name: orgName })).toBeVisible();
    await page.getByLabel(t.app.invitations.name, { exact: true }).fill(people.admin.name);
    await page.getByLabel(t.app.invitations.email, { exact: true }).fill(people.admin.email);
    await page.getByRole('button', { name: t.ops.invite }).click();
    await expect(page.getByRole('status').filter({ hasText: people.admin.email })).toBeVisible();
    await acceptInvitation(admin.page, people.admin.email, people.admin.name);
    for (const [who, role] of [
      [people.reviewer, 'qa_reviewer'],
      [people.approver, 'qa_approver'],
      [people.auditor, 'auditor'],
    ] as const) {
      expect((await post(admin.page, `/api/orgs/${slug}/invitations`, { displayName: who.name, email: who.email, roles: [role] })).status()).toBe(201);
    }
    await acceptInvitation(reviewer.page, people.reviewer.email, people.reviewer.name);
    await acceptInvitation(approver.page, people.approver.email, people.approver.name);
    await acceptInvitation(auditor.page, people.auditor.email, people.auditor.name);
    orgId = await organizationId();
    // The approver's account speaks English (IDN-D17): the approval is signed in English.
    expect((await approver.page.request.patch('/api/auth/me', { data: { locale: 'en' }, headers: { origin: ORIGIN } })).status()).toBe(204);
  });

  await test.step('the reviewer has an evaluated case (seeded): the tab lists what to decide, and «Sign and send» is off with the count', async () => {
    const { page } = reviewer;
    const report = await addVersion(orgId, { state: 'indexed', name: REPORT });
    const assignees = (await (await page.request.get(`/api/orgs/${slug}/cases/assignees`)).json()) as { items: CaseAssignee[] };
    const approverId = assignees.items.find((a) => a.displayName === people.approver.name)?.userId;
    const created = await post(page, `/api/orgs/${slug}/cases`, { content, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: approverId });
    const ids = (await created.json()) as { caseId: string; revisionId: string };
    caseId = ids.caseId;
    revisionId = ids.revisionId;
    expect(((await (await post(page, `/api/orgs/${slug}/cases/${caseId}/submit`, { expectedHeadRevisionId: ids.revisionId })).json()) as { outcome: string }).outcome).toBe('submitted');
    reviewerId = ((await (await page.request.get('/api/auth/session')).json()) as { user: { id: string } }).user.id;
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId: ids.revisionId, userId: reviewerId, state: 'completed' });
    tab = `/app/o/${slug}/cases/${caseId}/review`;
    await page.goto(`/app/o/${slug}/cases/${caseId}`);
    await page.getByRole('link', { name: t.app.cases.tabs.review, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${tab}$`));
    await expect(page.getByRole('heading', { name: r.title })).toBeVisible();
    await expect(page.getByText(fill(r.progress, { decided: 0, total: 7 }))).toBeVisible();
    const submit = page.getByRole('button', { name: r.submit });
    await expect(submit).toBeDisabled();
    await expect(submit).toHaveAccessibleDescription(fill(r.undecided.other, { count: 7 }));
    // Proposals on top; the most severe pending finding first; the downgraded claim folded, its sentence on request.
    await expect(page.getByRole('heading', { name: r.proposals })).toBeVisible();
    await expect(page.getByText(SEEDED.downgraded)).toHaveCount(0);
    await expect(page.getByRole('note').filter({ hasText: t.app.evaluation.aiBand })).toBeVisible();
    // The sections it abstained in propose nothing, and are named.
    const s = t.app.evaluation.sections;
    await expect(page.getByText(fill(r.insufficientSections, { sections: `${s.impact}, ${s.root_cause}, ${s.effectiveness} y ${s.recommendation}` }))).toBeVisible();
    await capture(page, 'review-deciding');
  });

  await test.step('what the model did not read and the conflict of its proposal are said where it is decided (simulated over HTTP)', async () => {
    const { page } = reviewer;
    const v = t.app.evaluation;
    const notice = page.getByRole('region', { name: v.notRead.title });
    await expect(notice).toHaveCount(0);
    const detail = (url: URL) => /\/evaluations\/[0-9a-f-]{36}$/.test(url.pathname);
    await page.route(detail, async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as EvaluationDetail;
      const documents = body.documents.map((d) => ({ ...d, entered: 'omitted' as const }));
      const sections = body.sections.map((s) => (s.section === 'recommendation' ? { ...s, status: 'assessed' as const, value: 'complete_for_qa_decision' } : s));
      await route.fulfill({ response: real, json: { ...body, documents, sections, recommendationConflict: true } });
    });
    await page.reload();
    await expect(notice.getByRole('listitem').filter({ hasText: REPORT })).toContainText(v.notRead.omitted);
    await expect(card(page, v.valueLabels.recommendation).getByText(v.recommendationConflict)).toBeVisible();
    await expect(page.getByText(v.recommendationConflict)).toHaveCount(1);
    await capture(page, 'review-not-read-whole');
    await page.unroute(detail);
    await page.reload();
    await expect(page.getByText(fill(r.progress, { decided: 0, total: 7 }))).toBeVisible();
    await expect(notice).toHaveCount(0);
  });

  await test.step('«Evaluate with AI» waits for a valid read of the review: none after a 503, even following a read with no decision; with one, it warns', async () => {
    const { page } = reviewer;
    const v = t.app.evaluation;
    const estimate = `**/api/orgs/${slug}/cases/*/evaluations/estimate`;
    await page.route(estimate, async (route) => {
      const real = await route.fetch();
      await route.fulfill({ response: real, json: { ...((await real.json()) as object), aiAvailable: true } });
    });
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation, exact: true }).click();
    const launch = page.getByRole('button', { name: v.launch });
    await launch.click();
    let dialog = page.getByRole('dialog');
    await expect(dialog.getByText(v.reasonNeeded)).toBeVisible();
    await expect(dialog.getByText(v.decisionsWarning)).toHaveCount(0);
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    const reviewRead = `**/api/orgs/${slug}/cases/${caseId}/review`;
    // The review read with no decision is read again, slowly on purpose: meanwhile that older answer
    // does not let anyone ask for an evaluation.
    let released!: () => void;
    const slow = new Promise<void>((resolve) => (released = resolve));
    await page.route(reviewRead, async (route) => {
      await slow;
      await route.continue();
    });
    await page.getByRole('link', { name: t.app.cases.tabs.content, exact: true }).click();
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation, exact: true }).click();
    await expect(launch).toBeDisabled();
    await page.waitForTimeout(1_500);
    await expect(launch).toBeDisabled();
    released();
    await expect(launch).toBeEnabled();
    await page.unroute(reviewRead);
    // The next read fails: that error wins over the older answer with no decision.
    await page.route(reviewRead, (route) => route.fulfill({ status: 503, json: { error: 'internal' } }));
    await page.getByRole('link', { name: t.app.cases.tabs.content, exact: true }).click();
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation, exact: true }).click();
    const failed = page.getByRole('alert').filter({ hasText: v.decisionsCheckFailed });
    await expect(failed).toBeVisible();
    await expect(launch).toBeDisabled();
    await capture(page, 'review-reevaluate-unknown');
    await page.unroute(reviewRead);
    await failed.getByRole('button', { name: t.app.retry }).click();
    await expect(launch).toBeEnabled();

    // With a decision on the current evaluation, the dialog warns that it stays in this QA review.
    await page.getByRole('link', { name: t.app.cases.tabs.review, exact: true }).click();
    await decideOn(card(page, v.valueLabels.classification), r.options.accepted, r.decisions.accepted);
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation, exact: true }).click();
    await launch.click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByText(v.decisionsWarning)).toBeVisible();
    await capture(page, 'review-reevaluate-warning', { window: true });
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    await page.unroute(estimate);
  });

  await test.step('a new evaluation asked for in another session takes no draft away: it stays, closed, until the reviewer moves on; the superseded QA review stays inspectable, read only', async () => {
    const { page } = reviewer;
    const v = t.app.evaluation;
    await page.getByRole('link', { name: t.app.cases.tabs.review, exact: true }).click();
    // A draft on the CAPA proposal, which has the same key in every evaluation.
    const capa = card(page, v.valueLabels.capa);
    await capa.getByLabel(r.options.rejected, { exact: true }).check();
    await capa.getByLabel(r.comment, { exact: true }).fill('Borrador de la evaluación anterior');
    // Another session asks for a new evaluation (seeded); this page learns it when its next order is refused.
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'completed' });
    const rule = card(page, t.app.cases.rules.capa_effectiveness.failed);
    await rule.getByLabel(r.options.accepted, { exact: true }).check();
    await rule.getByRole('button', { name: r.save }).click();
    await expect(page.getByText(r.movedOn.replaced)).toBeVisible();
    const left = page.locator('li', { hasText: v.valueLabels.capa }).filter({ has: page.getByRole('button', { name: r.discardDraft }) }).getByLabel(r.comment, { exact: true });
    await expect(left).toHaveValue('Borrador de la evaluación anterior');
    await expect(left).not.toBeEditable();
    await expect(page.getByRole('button', { name: r.save })).toHaveCount(0);
    await capture(page, 'review-moved-on');
    await page.getByRole('button', { name: r.movedOn.next }).click();
    await expect(page.getByText(r.supersededNotice)).toBeVisible();
    await expect(page.getByText(fill(r.progress, { decided: 0, total: 7 }))).toBeVisible();
    const newCapa = card(page, v.valueLabels.capa);
    await expect(newCapa.getByText(r.pending)).toBeVisible();
    await expect(newCapa.getByLabel(r.options.rejected, { exact: true })).not.toBeChecked();
    await expect(newCapa.getByLabel(r.comment, { exact: true })).toHaveCount(0);
    expect(await page.locator('input').evaluateAll((inputs) => inputs.some((i) => (i as HTMLInputElement).value === 'Borrador de la evaluación anterior'))).toBe(false);
    // The superseded cycle, with what was decided there, read only.
    const superseded = page.getByRole('region', { name: r.history }).getByRole('article');
    await expect(superseded.getByText(r.supersededCycleNote)).toBeVisible();
    await superseded.getByRole('button', { name: r.showCycle }).click();
    const decided = superseded.getByRole('listitem').filter({ hasText: v.valueLabels.classification });
    await expect(decided.getByText(fill(r.decision, { decision: r.decisions.accepted }))).toBeVisible();
    await expect(superseded.getByRole('button', { name: r.save })).toHaveCount(0);
    await expect(superseded.getByRole('button', { name: r.change })).toHaveCount(0);
    await capture(page, 'review-superseded');
    await superseded.getByRole('button', { name: r.hideCycle }).click();

    // The same with a manual finding being written, when the page reads the review again by itself.
    await page.getByRole('button', { name: r.addManual }).click();
    const dialog = page.getByRole('dialog', { name: r.manual.title });
    const statement = dialog.getByLabel(r.manual.statement, { exact: true });
    await statement.fill('Hallazgo a medio escribir');
    await dialog.getByLabel(r.manual.search, { exact: true }).fill('cajas con el lote');
    await dialog.getByRole('listitem').filter({ hasText: SEEDED.documentQuote }).getByRole('button', { name: r.manual.use }).click();
    const quote = dialog.getByLabel(r.manual.quote, { exact: true });
    await quote.fill(SEEDED.documentQuote);
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'completed' });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
    await expect(dialog.getByText(r.manual.closed)).toBeVisible();
    await expect(statement).toHaveValue('Hallazgo a medio escribir');
    await expect(dialog.getByRole('button', { name: r.manual.submit })).toHaveCount(0);
    // Read only, the passage too, and still there to be copied.
    await expect(quote).toHaveValue(SEEDED.documentQuote);
    for (const field of [statement, quote]) await expect(field).not.toBeEditable();
    await expect(dialog.getByRole('button', { name: r.manual.change })).toHaveCount(0);
    await expect(dialog.getByText(r.manual.checking)).toHaveCount(0);
    await expect(dialog.getByLabel(r.manual.severity, { exact: true })).toBeDisabled();
    await quote.press('ControlOrMeta+a');
    expect(await quote.evaluate((el) => (el as HTMLTextAreaElement).value.slice((el as HTMLTextAreaElement).selectionStart, (el as HTMLTextAreaElement).selectionEnd))).toBe(SEEDED.documentQuote);
    await capture(page, 'review-manual-closed', { window: true });
    // Closing it asks before what is written is lost; then the page is on the new evaluation.
    const ask = page.getByRole('dialog', { name: t.app.unsaved.title });
    await page.keyboard.press('Escape');
    await expect(ask.getByText(r.manual.discardText)).toBeVisible();
    await ask.getByRole('button', { name: t.app.unsaved.stay }).click();
    await expect(ask).toHaveCount(0);
    await expect(statement).toHaveValue('Hallazgo a medio escribir');
    await page.keyboard.press('Escape');
    await ask.getByRole('button', { name: r.manual.discard }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(fill(r.progress, { decided: 0, total: 7 }))).toBeVisible();
    await expect(page.getByRole('button', { name: r.addManual })).toBeVisible();
  });

  await test.step('deciding: accept, reject with a comment, correct, a downgraded claim and the proposals', async () => {
    const { page } = reviewer;
    const v = t.app.evaluation;
    // A comment is required to reject: said in place, nothing saved.
    const rule = card(page, t.app.cases.rules.capa_effectiveness.failed);
    await rule.getByLabel(r.options.rejected, { exact: true }).check();
    await rule.getByRole('button', { name: r.save }).click();
    await expect(rule.getByText(r.commentRequired)).toBeVisible();
    await rule.getByLabel(r.comment, { exact: true }).fill('La eficacia se verifica en el plan de la CAPA');
    await rule.getByRole('button', { name: r.save }).click();
    await expect(rule.getByText(fill(r.decision, { decision: r.decisions.rejected }))).toBeVisible();
    await expect(rule).toBeFocused();
    await expect(announced(page, fill(r.saved, { decided: 1, total: 7 }))).toHaveCount(1);

    await decideOn(card(page, SEEDED.capa), r.options.corrected, r.decisions.corrected, { statement: CORRECTED, comment: 'Precisa qué lotes faltan' });
    const corrected = page.locator('li', { hasText: CORRECTED });
    await expect(corrected.getByText(r.aiCorrected)).toBeVisible();
    await expect(corrected.getByText(SEEDED.capa)).toBeVisible();
    await expect(corrected.getByText(fill(r.correctedTo, { value: CORRECTED }))).toBeVisible();

    // A draft started here; another session of the reviewer decides the same card meanwhile.
    const missing = card(page, SEEDED.missing);
    await missing.getByLabel(r.options.rejected, { exact: true }).check();
    await missing.getByLabel(r.comment, { exact: true }).fill('Borrador que no se guarda');
    const other = await newPage(browser);
    await signIn(other.page, people.reviewer.email, PASSWORD, false, tab);
    await expect(other.page.getByRole('heading', { name: r.title })).toBeVisible();
    // Back goes to the sign-in, which takes the page away as any other: it asks first too.
    const theirs = card(other.page, SEEDED.missing);
    await theirs.getByLabel(r.options.accepted, { exact: true }).check();
    await other.page.evaluate(() => history.back());
    const leave = other.page.getByRole('dialog');
    await expect(leave.getByText(t.app.unsaved.leaveText)).toBeVisible();
    await leave.getByRole('button', { name: t.app.unsaved.stay }).click();
    await expect(other.page).toHaveURL(new RegExp(`${tab}$`));
    await expect(theirs.getByLabel(r.options.accepted, { exact: true })).toBeChecked();
    await decideOn(theirs, r.options.accepted, r.decisions.accepted);
    await other.page.close();
    expect(other.errors).toEqual([]);
    // Read again (another card saved here): the draft is not sent over the new decision, and says why.
    await decideOn(card(page, SEEDED.supported), r.options.accepted, r.decisions.accepted);
    await expect(missing.getByText(r.conflict)).toBeVisible();
    await expect(missing.getByRole('button', { name: r.save })).toBeDisabled();
    await capture(page, 'review-conflict');
    await missing.getByRole('button', { name: r.discardDraft }).click();
    await expect(missing.getByText(fill(r.decision, { decision: r.decisions.accepted }))).toBeVisible();
    await decideOn(card(page, v.valueLabels.classification), r.options.accepted, r.decisions.accepted);
    await decideOn(card(page, v.valueLabels.capa), r.options.corrected, r.decisions.corrected, { value: 'inadequate', comment: 'Sin evaluación de impacto la CAPA no es adecuada' });
    // «Next pending» takes the focus to the one left, the folded downgraded claim, unfolding it.
    await page.getByRole('button', { name: r.nextPending }).first().click();
    const weak = page.locator('li', { hasText: r.downgradedClaim });
    await expect(weak).toBeFocused();
    await expect(page.getByRole('button', { name: fill(r.downgraded, { count: 1 }) })).toHaveAttribute('aria-expanded', 'true');
    // Only «Noted» or «Discard», and its sentence on request.
    await expect(weak.getByLabel(r.options.corrected, { exact: true })).toHaveCount(0);
    await weak.getByRole('button', { name: r.showStatement }).click();
    await expect(weak.getByText(SEEDED.downgraded)).toBeVisible();
    // Folded and unfolded while it is saved, slowly on purpose: it stays locked, as it was sent.
    const order = `**/api/orgs/${slug}/cases/${caseId}/review/decisions?*`;
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    await page.route(order, async (route) => {
      await slow;
      await route.continue();
    });
    await weak.getByLabel(r.downgradedOptions.rejected, { exact: true }).check();
    await weak.getByLabel(r.comment, { exact: true }).fill('Sin evidencia en el expediente');
    await weak.getByRole('button', { name: r.save }).click();
    const fold = page.getByRole('button', { name: fill(r.downgraded, { count: 1 }) });
    await fold.click();
    await expect(weak).toHaveCount(0);
    await fold.click();
    await expect(weak.getByLabel(r.comment, { exact: true })).toBeDisabled();
    await expect(weak.getByLabel(r.comment, { exact: true })).toHaveValue('Sin evidencia en el expediente');
    answer();
    await expect(weak.getByText(fill(r.decision, { decision: r.downgradedDecisions.rejected }))).toBeVisible();
    await page.unroute(order);
    // Exact: the live region repeats the count after «decision saved».
    await expect(page.getByText(fill(r.progress, { decided: 7, total: 7 }), { exact: true })).toBeVisible();
  });

  await test.step('a decision being changed and not saved blocks the signature and asks before leaving; put back as it was, there is nothing to save', async () => {
    const { page } = reviewer;
    const u = t.app.unsaved;
    const item = card(page, SEEDED.supported);
    const submit = page.getByRole('button', { name: r.submit });
    await expect(submit).toBeEnabled();
    await item.getByRole('button', { name: r.change }).click();
    await item.getByLabel(r.options.rejected, { exact: true }).check();
    await item.getByLabel(r.comment, { exact: true }).fill('Borrador sin guardar');
    await expect(submit).toBeDisabled();
    await expect(submit).toHaveAccessibleDescription(fill(r.unsaved.one, { count: 1 }));
    await capture(page, 'review-unsaved');
    await page.getByRole('link', { name: t.app.cases.tabs.content, exact: true }).click();
    const leave = page.getByRole('dialog');
    await expect(leave.getByText(u.leaveText)).toBeVisible();
    await leave.getByRole('button', { name: u.stay }).click();
    await expect(page).toHaveURL(new RegExp(`${tab}$`));
    await expect(item.getByLabel(r.comment, { exact: true })).toHaveValue('Borrador sin guardar');
    await page.getByRole('button', { name: t.app.user.menu }).first().click();
    await page.getByRole('menuitem', { name: t.app.user.signOut }).click();
    await expect(page.getByRole('dialog').getByText(u.signOutText)).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: u.stay }).click();
    // Emptying a field presses a key on what has the focus, and a dialog keeps it until it is gone.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // As the saved decision says: nothing left to lose, a correction started and left behind included.
    await item.getByLabel(r.comment, { exact: true }).fill('');
    await expect(item.getByLabel(r.comment, { exact: true })).toHaveValue('');
    await item.getByLabel(r.options.corrected, { exact: true }).check();
    await item.getByLabel(r.correctedStatement, { exact: true }).fill('Una corrección que se abandona');
    await item.getByLabel(r.options.accepted, { exact: true }).check();
    await expect(submit).toBeEnabled();
    await item.getByRole('button', { name: r.cancel, exact: true }).click();
  });

  await test.step('a review that stops matching what was recorded while something is written shows that text only, read only; the finding being written, without its passage', async () => {
    const { page } = reviewer;
    const v = t.app.evaluation;
    const base = `/api/orgs/${slug}/cases/${caseId}`;
    const review = (url: URL) => url.pathname === `${base}/review`;
    const decisions = (url: URL) => url.pathname === `${base}/review/decisions`;
    const reports = (url: URL) => url.pathname === `${base}/reports`;
    const readAgain = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
    const refused = { status: 409, json: { error: 'not_verifiable' } };
    const item = card(page, SEEDED.supported);
    await item.getByRole('button', { name: r.change }).click();
    await item.getByLabel(r.options.rejected, { exact: true }).check();
    await item.getByLabel(r.comment, { exact: true }).fill('La cita no lo sostiene');
    await page.route(review, (route) => route.fulfill(refused));
    await page.route(decisions, (route) => route.fulfill(refused));
    await page.route(reports, (route) => route.fulfill({ status: 503, json: { error: 'internal' } }));
    await item.getByRole('button', { name: r.save }).click();
    await expect(page.getByText(r.notVerifiable.title)).toBeVisible();
    const written = page.getByRole('region', { name: r.written.title });
    await expect(written.getByRole('listitem')).toHaveCount(1);
    await expect(written.getByText(r.written.finding)).toBeVisible();
    await expect(written.getByText(fill(r.written.chosen, { option: r.options.rejected }))).toBeVisible();
    const comment = written.getByLabel(r.comment, { exact: true });
    await expect(comment).toHaveValue('La cita no lo sostiene');
    await expect(comment).not.toBeEditable();
    // Nothing of the refused result: its findings, its proposals, the decisions and their count.
    for (const text of [SEEDED.supported, SEEDED.missing, CORRECTED, v.valueLabels.classification, r.pending]) await expect(page.getByText(text)).toHaveCount(0);
    await expect(page.getByText(fill(r.progress, { decided: 7, total: 7 }), { exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: r.title, exact: true })).toBeFocused();
    // Its reports could not be read: said, with a way to try again.
    const failed = page.getByRole('alert').filter({ hasText: r.reports.loadFailed });
    await expect(failed).toBeVisible();
    await capture(page, 'review-not-verifiable-written');
    await page.unroute(reports);
    await failed.getByRole('button', { name: t.app.retry }).click();
    await expect(failed).toHaveCount(0);
    // Once it matches again, the draft is on its card as it was.
    await page.unroute(review);
    await page.unroute(decisions);
    await readAgain();
    await expect(item.getByLabel(r.comment, { exact: true })).toHaveValue('La cita no lo sostiene');
    await item.getByRole('button', { name: r.cancel, exact: true }).click();

    await page.getByRole('button', { name: r.addManual }).click();
    const dialog = page.getByRole('dialog', { name: r.manual.title });
    await dialog.getByLabel(r.manual.statement, { exact: true }).fill('Hallazgo a medio escribir');
    await dialog.getByLabel(r.manual.search, { exact: true }).fill('cajas con el lote');
    await dialog.getByRole('listitem').filter({ hasText: SEEDED.documentQuote }).getByRole('button', { name: r.manual.use }).click();
    await dialog.getByLabel(r.manual.quote, { exact: true }).fill('se detectan cajas');
    await expect(dialog.getByText(SEEDED.documentQuote)).toBeVisible();
    await page.route(review, (route) => route.fulfill(refused));
    await readAgain();
    await expect(dialog.getByText(r.manual.refused)).toBeVisible();
    await expect(dialog.getByLabel(r.manual.statement, { exact: true })).toHaveValue('Hallazgo a medio escribir');
    await expect(dialog.getByLabel(r.manual.quote, { exact: true })).toHaveValue('se detectan cajas');
    await expect(dialog.getByText(SEEDED.documentQuote)).toHaveCount(0);
    await capture(page, 'review-not-verifiable-manual', { window: true });
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: t.app.unsaved.title }).getByRole('button', { name: r.manual.discard }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.unroute(review);
    await readAgain();
    await expect(page.getByRole('button', { name: r.submit })).toBeEnabled();
  });

  await test.step('a manual finding with a verified quote, added once although its first answer is lost; an invented one is refused', async () => {
    const { page } = reviewer;
    const m = r.manual;
    await page.getByRole('button', { name: r.addManual }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(m.statement, { exact: true }).fill(MANUAL);
    await dialog.getByLabel(m.search, { exact: true }).fill('cajas con el lote');
    await dialog.getByRole('listitem').filter({ hasText: SEEDED.documentQuote }).getByRole('button', { name: m.use }).click();
    await dialog.getByLabel(m.quote, { exact: true }).fill('Las cajas se destruyeron antes de la inspección final');
    await expect(dialog.getByText(m.reasons.not_found)).toBeVisible();
    await dialog.getByRole('button', { name: m.submit }).click();
    // The server refuses it too; it is said once, by the check already on screen.
    await expect(dialog.getByRole('button', { name: m.submit })).toBeEnabled();
    await expect(dialog.getByText(m.reasons.not_found)).toHaveCount(1);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    // It was locked while it was sent; refused, the focus is where it was.
    await expect(dialog.getByRole('button', { name: m.submit })).toBeFocused();
    await capture(page, 'review-manual-refused', { window: true });
    await dialog.getByLabel(m.quote, { exact: true }).fill(SEEDED.documentQuote);
    await expect(dialog.getByText(m.verified)).toBeVisible();
    await capture(page, 'review-manual-dialog', { window: true });
    // The server adds it and its answer never arrives; an attempt with nothing in the statement comes in between.
    await page.route(`**/api/orgs/${slug}/cases/${caseId}/review/manual-findings?*`, async (route) => {
      await route.fetch();
      await route.abort();
    }, { times: 1 });
    await dialog.getByRole('button', { name: m.submit }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await dialog.getByLabel(m.statement, { exact: true }).fill('');
    await dialog.getByRole('button', { name: m.submit }).click();
    await expect(dialog.getByText(m.statementRequired)).toBeVisible();
    await dialog.getByLabel(m.statement, { exact: true }).fill(MANUAL);
    await dialog.getByRole('button', { name: m.submit }).click();
    await expect(dialog).toHaveCount(0);
    const manual = page.locator('li', { hasText: MANUAL });
    await expect(manual).toHaveCount(1);
    await expect(manual.getByText(r.manualBadge, { exact: true })).toBeVisible();
    await expect(manual.getByText(fill(t.app.evaluation.quoted, { text: SEEDED.documentQuote }))).toBeVisible();
    await expect(page.getByRole('button', { name: r.submit })).toBeEnabled();
    await capture(page, 'review-ready');
  });

  await test.step('a refusal by segregation says which condition is met and offers «Reassign» (simulated over HTTP)', async () => {
    const { page } = reviewer;
    const casePath = `/api/orgs/${slug}/cases/${caseId}`;
    const theCase = (url: URL) => url.pathname === casePath;
    const theReview = (url: URL) => url.pathname === `${casePath}/review`;
    // As the server would answer if the assigned approver were the case's creator.
    await page.route(theCase, async (route) => {
      const real = await route.fetch();
      await route.fulfill({ response: real, json: { ...((await real.json()) as object), approver: { userId: reviewerId, displayName: people.reviewer.name } } });
    });
    await page.route(theReview, async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as { permissions: object; refusals: object };
      await route.fulfill({ response: real, json: { ...body, permissions: { ...body.permissions, submit: false }, refusals: { ...body.refusals, submit: 'same_person' } } });
    });
    await page.reload();
    await expect(page.getByText(fill(r.segregation.assigned, { reason: r.segregation.reasons.creator }))).toBeVisible();
    await expect(page.getByRole('button', { name: r.submit })).toBeDisabled();
    await capture(page, 'review-segregation');
    await page.getByRole('button', { name: r.reassign }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(fill(t.app.cases.actions.reassignTitle, { reference: 'DEV-0001' }))).toBeVisible();
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    await page.unroute(theCase);
    await page.unroute(theReview);
    await page.reload();
    await expect(page.getByRole('button', { name: r.submit })).toBeEnabled();
  });

  await test.step('a signature over a record someone changed is refused, reads the review again and is given only in a dialog opened again', async () => {
    const { page } = reviewer;
    const dialog = page.getByRole('dialog');
    await page.getByRole('button', { name: r.submit }).click();
    await expect(dialog.getByLabel(r.sign.password, { exact: true })).toBeVisible();
    // Another session of the reviewer changes the comment of a decision.
    const review = `/api/orgs/${slug}/cases/${caseId}/review`;
    const read = async () => (await (await page.request.get(review)).json()) as ReviewTabView;
    const before = await read();
    const decision = before.review?.decisions.find((d) => d.decision === 'accepted') as DecisionView;
    const comment = 'Comentario añadido desde otra sesión';
    const changed = await page.request.put(`${review}/decisions?evaluationId=${before.evaluationId}`, { data: { target: decision.target, expectedDecisionId: decision.id, decision: 'accepted', comment }, headers: { origin: ORIGIN } });
    expect(changed.status()).toBe(200);
    await dialog.getByLabel(r.sign.password, { exact: true }).fill(PASSWORD);
    await dialog.getByLabel(r.sign.code, { exact: true }).fill('000000');
    await dialog.getByRole('button', { name: r.sign.submitReview }).click();
    await expect(dialog.getByText(r.sign.stale)).toBeVisible();
    // The old record is not signed again from here; what changed is already on the page behind.
    await expect(dialog.getByRole('button', { name: r.sign.submitReview })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: t.app.close })).toBeFocused();
    await capture(page, 'review-sign-stale', { window: true });
    await dialog.getByRole('button', { name: t.app.close }).click();
    await expect(page.getByText(fill(r.commentLine, { comment }))).toBeVisible();
    await expect(page.getByRole('button', { name: r.submit })).toBeEnabled();
  });

  await test.step('«Sign and send»: the literal meaning and declaration; a wrong password is refused in place; then signed: in approval, «Reviewed by»', async () => {
    const { page } = reviewer;
    // A decision with its comment, changed and put back before signing: nothing to save, and its form stays open.
    const capa = page.getByRole('region', { name: r.findings }).getByRole('listitem').filter({ hasText: CORRECTED }).first();
    await capa.getByRole('button', { name: r.change }).click();
    await capa.getByLabel(r.options.accepted, { exact: true }).check();
    await capa.getByLabel(r.options.corrected, { exact: true }).check();
    await expect(capa.getByLabel(r.comment, { exact: true })).toHaveValue('Precisa qué lotes faltan');
    await page.getByRole('button', { name: r.submit }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(signatureMeaningText('qa_review_reviewed', 1, 'es', { ref: 'DEV-0001', n: 1 }))).toBeVisible();
    await expect(dialog.getByText(signatureDeclaration(1, 'es'))).toBeVisible();
    await expect(dialog.getByText('Revisado por', { exact: true })).toBeVisible();
    // What is signed is the dialog's accessible description.
    await expect(dialog).toHaveAccessibleDescription(/hago mías las decisiones registradas.*equivalente jurídicamente vinculante/);
    await capture(page, 'review-sign-submit', { window: true });
    await dialog.getByLabel(r.sign.password, { exact: true }).fill('una contraseña equivocada');
    await dialog.getByLabel(r.sign.code, { exact: true }).fill('000000');
    await dialog.getByRole('button', { name: r.sign.submitReview }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: r.sign.invalidCredentials })).toBeVisible();
    // The secrets are cleared after the answer; the dialog stays open.
    await expect(dialog.getByLabel(r.sign.password, { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel(r.sign.code, { exact: true })).toHaveValue('');
    await capture(page, 'review-sign-refused', { window: true });
    await dialog.getByLabel(r.sign.password, { exact: true }).fill(PASSWORD);
    await dialog.getByLabel(r.sign.code, { exact: true }).fill(await code(people.reviewer.email));
    await dialog.getByRole('button', { name: r.sign.submitReview }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(r.states.submitted, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(t.app.cases.states.in_approval).first()).toBeVisible();
    const signatures = page.getByRole('region', { name: r.signatures });
    await expect(signatures.getByRole('region', { name: `Revisado por ${people.reviewer.name}` })).toBeVisible();
    await expect(signatures.getByText(people.reviewer.email)).toBeVisible();
    await expect(signatures.getByText(r.pendingApproval)).toBeVisible();
    await expect(page.getByRole('button', { name: r.submit })).toHaveCount(0);
    await capture(page, 'review-submitted');
  });

  await test.step('«My work» lists it for the approver, with their part; the approver reads it as sent and returns it with a reason (in English)', async () => {
    const { page } = approver;
    await page.goto(`/app/o/${slug}`);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    const row = page.getByRole('row').filter({ hasText: 'DEV-0001' });
    await expect(row.getByText(en.app.cases.states.in_approval)).toBeVisible();
    await expect(row.getByRole('cell', { name: en.app.cases.approver, exact: true })).toBeVisible();
    await page.goto(tab);
    await expect(page.getByText(w.readOnlyApprover)).toBeVisible();
    await expect(page.getByRole('button', { name: w.save })).toHaveCount(0);
    await expect(page.getByRole('button', { name: w.addManual })).toHaveCount(0);
    await capture(page, 'review-approver');
    await page.getByRole('button', { name: w.returnAction }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(en.app.reason, { exact: true }).fill('Justify the CAPA correction against the batch list');
    await capture(page, 'review-return-dialog', { window: true });
    await dialog.getByRole('button', { name: w.returnAction }).click();
    await expect(dialog).toHaveCount(0);
    await expect(announced(page, w.returnedDone)).toHaveCount(1);
  });

  await test.step('the reviewer sees «Returned» with the reason, changes a decision and signs again', async () => {
    const { page } = reviewer;
    // On the page it was signed from, never loaded again: what was signed is changed from an empty comment.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
    await expect(page.getByText(r.returned, { exact: true })).toBeVisible();
    const capa = page.getByRole('region', { name: r.findings }).getByRole('listitem').filter({ hasText: CORRECTED }).first();
    await expect(capa.getByLabel(r.options.corrected, { exact: true })).toBeChecked();
    await expect(capa.getByLabel(r.comment, { exact: true })).toHaveValue('');
    await capa.getByLabel(r.options.accepted, { exact: true }).check();
    await expect(capa.getByLabel(r.comment, { exact: true })).toHaveValue('');
    await capa.getByRole('button', { name: r.save }).click();
    await expect(capa.getByText(r.commentRequiredSigned)).toBeVisible();
    await capa.getByRole('button', { name: r.cancel, exact: true }).click();
    await page.goto(tab);
    await expect(page.getByText(r.returned, { exact: true })).toBeVisible();
    await expect(page.getByText(/Justify the CAPA correction against the batch list/).first()).toBeVisible();
    await capture(page, 'review-returned');
    // What was signed is undone only saying why: a manual finding that was in the submission…
    await page.getByRole('button', { name: fill(r.retractLabel, { statement: MANUAL }) }).click();
    const retraction = page.getByRole('dialog');
    await expect(retraction.getByText(fill(r.retractSigned, { numbers: 1 }))).toBeVisible();
    await retraction.getByRole('button', { name: r.retract }).click();
    await expect(retraction.getByText(t.auth.fields.reason)).toBeVisible();
    await capture(page, 'review-retract-signed', { window: true });
    await retraction.getByRole('button', { name: t.app.cancel }).click();
    // …and a decision, also to accept it again: the old comment is not kept by inertia.
    const signed = card(page, t.app.cases.rules.capa_effectiveness.failed);
    await signed.getByRole('button', { name: r.change }).click();
    await signed.getByLabel(r.options.accepted, { exact: true }).check();
    await expect(signed.getByLabel(r.comment, { exact: true })).toHaveValue('');
    await expect(signed.getByText(r.commentHintSigned)).toBeVisible();
    await signed.getByRole('button', { name: r.save }).click();
    await expect(signed.getByText(r.commentRequiredSigned)).toBeVisible();
    await expect(signed.getByLabel(r.comment, { exact: true })).toBeFocused();
    await capture(page, 'review-change-signed');
    await signed.getByRole('button', { name: r.cancel, exact: true }).click();
    const supported = card(page, SEEDED.supported);
    await supported.getByRole('button', { name: r.change }).click();
    await decideOn(supported, r.options.rejected, r.decisions.rejected, { comment: 'La cita no basta para situar el defecto' });
    await page.getByRole('button', { name: r.submit }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(r.sign.password, { exact: true }).fill(PASSWORD);
    await dialog.getByLabel(r.sign.code, { exact: true }).fill(await code(people.reviewer.email));
    await dialog.getByRole('button', { name: r.sign.submitReview }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(r.states.submitted, { exact: true }).first()).toBeVisible();
    // The returned submission keeps its signature, with its meaning, in sight.
    const returnedOnes = page.getByRole('region', { name: r.returnedSubmissions });
    await expect(returnedOnes.getByRole('region', { name: `Revisado por ${people.reviewer.name}` })).toBeVisible();
    await expect(returnedOnes.getByText(signatureMeaningText('qa_review_reviewed', 1, 'es', { ref: 'DEV-0001', n: 1 }))).toBeVisible();
    // And what it signed: the decision that has changed since, which its card keeps among the earlier ones too.
    const accepted = fill(r.decision, { decision: r.decisions.accepted });
    await returnedOnes.getByText(fill(r.signedContent, { number: 1 })).click();
    await expect(returnedOnes.getByRole('listitem').filter({ hasText: SEEDED.supported }).last().getByText(accepted)).toBeVisible();
    // A claim without evidence can be told apart there too, by its sentence on request.
    await returnedOnes.getByRole('button', { name: r.showStatement }).click();
    await expect(returnedOnes.getByText(SEEDED.downgraded)).toBeVisible();
    const decided = page.getByRole('region', { name: r.findings }).getByRole('listitem').filter({ hasText: SEEDED.supported }).first();
    await expect(decided.getByText(fill(r.decision, { decision: r.decisions.rejected }))).toBeVisible();
    await decided.getByText(/^Decisiones anteriores/).click();
    await expect(decided.getByRole('listitem').filter({ hasText: fill(r.signedIn, { numbers: 1 }) }).getByText(accepted)).toBeVisible();
    await capture(page, 'review-resubmitted');
  });

  await test.step('the approval dialog by keyboard traps and returns the focus; signed in English: approved, both signatures', async () => {
    const { page } = approver;
    await page.goto(tab);
    const approve = page.getByRole('button', { name: w.approve });
    await approve.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(signatureMeaningText('qa_review_approved', 1, 'en', { ref: 'DEV-0001', n: 1 }))).toBeVisible();
    await expect(dialog.getByText('Approved by', { exact: true })).toBeVisible();
    // Tab goes round the dialog's controls and never reaches a control of the page behind it: at most
    // Base UI's own focus guard, which hands the focus back to the dialog.
    const outside: string[] = [];
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press('Tab');
      const where = await page.evaluate(async () => {
        // The guard hands the focus back in the next frame; a key pressed before it, faster than any
        // keyboard repeats, would go on from the guard to the page.
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const at = document.activeElement;
        // Between a guard and the control it hands the focus to, nothing may hold it for an instant (the body).
        return !at || at === document.body || at.closest('[role="dialog"]') || at.hasAttribute('data-base-ui-focus-guard') ? null : `${at.tagName} ${at.textContent?.slice(0, 40) ?? ''}`;
      });
      if (where) outside.push(where);
    }
    expect(outside).toEqual([]);
    await expect(dialog.getByLabel(w.sign.password, { exact: true }).or(dialog.getByRole('button')).first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(approve).toBeFocused();
    await approve.click();
    await expect(dialog).toHaveAccessibleDescription(/I approve the AI-assisted QA review of record DEV-0001/);
    await capture(page, 'review-sign-approval', { window: true });
    await dialog.getByLabel(w.sign.password, { exact: true }).fill(PASSWORD);
    await dialog.getByLabel(w.sign.code, { exact: true }).fill(await code(people.approver.email));
    await dialog.getByRole('button', { name: w.sign.submitApproval }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(w.states.approved, { exact: true })).toBeVisible();
    const signatures = page.getByRole('region', { name: w.signatures });
    await expect(signatures.getByRole('region', { name: `Reviewed by ${people.reviewer.name}` })).toBeVisible();
    await expect(signatures.getByRole('region', { name: `Approved by ${people.approver.name}` })).toBeVisible();
    await expect(page.getByText(en.app.cases.states.review_approved).first()).toBeVisible();
    await capture(page, 'review-approved');
  });

  await test.step('the «Report» panel: generating, then ready in ES and EN; a failure shows «Retry» (simulated over HTTP)', async () => {
    const { page } = approver;
    const panel = page.getByRole('region', { name: w.reports.title, exact: true });
    await capture(page, 'review-report-pending');
    await expect(panel.getByText(w.reports.states.ready)).toHaveCount(2, { timeout: 120_000 });
    await expect(panel.getByText(w.reports.fileHash)).toHaveCount(2);
    await capture(page, 'review-report-ready');
    // A failed render, as the server would list it; «Retry» goes back to generating.
    const list = `**/api/orgs/${slug}/cases/${caseId}/reports`;
    let retried = false;
    await page.route(list, async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as { items: ReportView[] };
      const [first, ...rest] = body.items;
      const changed = first && { ...first, state: retried ? 'pending' : 'failed', errorCode: retried ? null : 'render_failed', fileSha256: null, sizeBytes: null, readyAt: null };
      await route.fulfill({ response: real, json: { items: [changed, ...rest] } });
    });
    await page.route(`**/api/orgs/${slug}/cases/${caseId}/reports/*/retries`, async (route) => {
      retried = true;
      await route.fulfill({ json: { status: 'done' } });
    });
    await page.reload();
    await expect(panel.getByText(w.reports.errors.render_failed)).toBeVisible();
    await capture(page, 'review-report-failed');
    await panel.getByRole('button', { name: fill(w.reports.retryLabel, { language: NAMES.es }) }).click();
    await expect(announced(page, w.reports.retried)).toHaveCount(1);
    await expect(panel.getByText(w.reports.states.pending)).toBeVisible();
    await page.unrouteAll({ behavior: 'wait' });
  });

  await test.step('the downloads are PDFs that carry the reference, both signatures and a statement; the auditor downloads too', async () => {
    const { page } = approver;
    await page.goto(tab);
    const panel = page.getByRole('region', { name: w.reports.title, exact: true });
    const spanish = await downloadFrom(page, panel.getByRole('button', { name: fill(w.reports.downloadLabel, { language: NAMES.es }) }), 'DEV-0001-r1-revision-qa-es.pdf');
    const text = (await pdfText(spanish)).pages.join('\n').replace(/\s+/g, ' ');
    expect(spanish.subarray(0, 5)).toEqual(new TextEncoder().encode('%PDF-'));
    expect(text).toContain('DEV-0001');
    expect(text).toContain(people.reviewer.name);
    expect(text).toContain(people.approver.name);
    expect(text).toContain(MANUAL);
    expect(text).not.toMatch(/PDF\/A|firmado digitalmente/i);
    const { page: reader } = auditor;
    await reader.goto(tab);
    const readerPanel = reader.getByRole('region', { name: r.reports.title, exact: true });
    // A stored copy that is missing (simulated over HTTP) is said as such, in each language, never as altered.
    const stored = (url: URL) => url.pathname.startsWith(`/api/orgs/${slug}/cases/${caseId}/reports/`) && url.pathname.endsWith('/file');
    for (const [where, row, texts] of [[page, panel, w.reports], [reader, readerPanel, r.reports]] as const) {
      await where.route(stored, (route) => route.fulfill({ status: 500, json: { error: 'object_missing' } }));
      await row.getByRole('button', { name: fill(texts.downloadLabel, { language: NAMES.en }) }).click();
      await expect(row.getByRole('alert')).toHaveText(texts.errors.object_missing);
      await expect(row.getByText(texts.errors.integrity_mismatch)).toHaveCount(0);
      await where.unroute(stored);
    }
    const english = await downloadFrom(reader, readerPanel.getByRole('button', { name: fill(r.reports.downloadLabel, { language: NAMES.en }) }), 'DEV-0001-r1-qa-review-en.pdf');
    expect((await pdfText(english)).pages.join(' ')).toContain('DEV-0001');
    await expect(reader.getByRole('button', { name: r.reports.retry })).toHaveCount(0);
    await expect(reader.getByRole('button', { name: r.approve })).toHaveCount(0);
  });

  await test.step('reopening with a reason: revision 2 in draft; the approval and its reports stay as history, still downloadable', async () => {
    const { page } = reviewer;
    await page.goto(`/app/o/${slug}/cases/${caseId}`);
    await page.getByRole('button', { name: t.app.cases.actions.menu }).click();
    await page.getByRole('menuitem', { name: t.app.cases.actions.reopenApproved }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(t.app.cases.actions.reopenApprovedText)).toBeVisible();
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('La CAPA cambia tras la auditoría del proveedor');
    await capture(page, 'review-reopen-dialog', { window: true });
    await dialog.getByRole('button', { name: t.app.cases.actions.reopenApproved }).click();
    await expect(page.getByText(t.app.cases.actions.reopenedApproved)).toBeVisible();
    await expect(page.getByText(fill(t.app.cases.headerLine, { reference: 'DEV-0001', number: 2, state: t.app.cases.states.draft }))).toBeVisible();
    await page.getByRole('link', { name: t.app.cases.tabs.review, exact: true }).click();
    await expect(page.getByRole('heading', { name: r.emptyTitle })).toBeVisible();
    const history = page.getByRole('region', { name: r.history });
    await expect(history.getByText(fill(r.historic, { number: 2 })).first()).toBeVisible();
    // The approved submission's two signatures and the returned one's.
    await expect(history.getByRole('region', { name: `Revisado por ${people.reviewer.name}` })).toHaveCount(2);
    await expect(history.getByRole('region', { name: `Aprobado por ${people.approver.name}` })).toBeVisible();
    const historic = await downloadFrom(page, history.getByRole('button', { name: fill(r.reports.downloadLabel, { language: NAMES.es }) }), 'DEV-0001-r1-revision-qa-es-historic.pdf');
    expect(historic.length).toBeGreaterThan(1000);
    // What was decided and written in the approved cycle, read only.
    const approvedCycle = history.getByRole('article').filter({ hasText: fill(r.historic, { number: 2 }) });
    await approvedCycle.getByRole('button', { name: r.showCycle }).click();
    await expect(approvedCycle.getByText(fill(r.correctedTo, { value: CORRECTED }))).toBeVisible();
    await expect(approvedCycle.getByRole('listitem').filter({ hasText: MANUAL }).getByText(r.manualBadge, { exact: true })).toBeVisible();
    await expect(approvedCycle.getByText(fill(r.progress, { decided: 7, total: 7 }))).toBeVisible();
    await expect(approvedCycle.getByRole('button', { name: r.change })).toHaveCount(0);
    await capture(page, 'review-history-content');
    await approvedCycle.getByRole('button', { name: r.hideCycle }).click();
    await capture(page, 'review-history');
  });

  await test.step('the case’s trail has its evaluations and QA reviews, named by when they began', async () => {
    const { page } = reviewer;
    await page.getByRole('link', { name: t.app.cases.tabs.audit, exact: true }).click();
    const trail = page.locator('main ol');
    for (const action of ['reviews.review.approved', 'reviews.review.returned', 'reviews.review.submitted', 'reviews.decision.recorded', 'cases.case.reopened'] as const) {
      await expect(trail.getByText(t.app.audit.actions[action], { exact: true }).first()).toBeVisible();
    }
    await expect(trail.getByText('Justify the CAPA correction against the batch list')).toBeVisible();
    const opened = trail.getByRole('listitem').filter({ hasText: t.app.audit.actions['reviews.review.opened'] }).first();
    await expect(opened.getByText(/^Revisión QA · abierta el \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/)).toBeVisible();
    await expect(trail.getByText(/^Informe · English, generado el /).first()).toBeVisible();
    await capture(page, 'review-case-audit');
    await page.getByRole('link', { name: t.app.cases.tabs.review, exact: true }).click();
  });

  await test.step('a cycle that no longer matches what was recorded says so and hides neither the others nor their reports; the current review, neither', async () => {
    const { page } = reviewer;
    const base = `/api/orgs/${slug}/cases/${caseId}`;
    const cycles = ((await (await page.request.get(`${base}/reviews`)).json()) as { items: ReviewSummary[] }).items;
    const old = cycles.find((x) => x.state === 'superseded') as ReviewSummary;
    const detail = (await (await page.request.get(`${base}/evaluations/${old.evaluationId}`)).json()) as EvaluationDetail;
    await tamperEvaluation('findings', detail.findings[1]?.id as string, "statement = 'Otra afirmación'");
    await page.goto(tab);
    const history = page.getByRole('region', { name: r.history });
    const damaged = history.getByRole('article').filter({ hasText: r.notVerifiable.badge });
    await expect(damaged.getByText(r.notVerifiable.cycle)).toBeVisible();
    await expect(damaged.getByRole('button', { name: r.showCycle })).toHaveCount(0);
    await expect(history.getByRole('region', { name: `Aprobado por ${people.approver.name}` })).toBeVisible();
    await capture(page, 'review-cycle-not-verifiable');

    // The case's own review in that state: signed, only the operator can help; still open, another evaluation.
    const review = (url: URL) => url.pathname === `${base}/review`;
    const theCase = (url: URL) => url.pathname === base;
    await page.route(review, (route) => route.fulfill({ status: 409, json: { error: 'not_verifiable' } }));
    for (const [state, evaluate, text, name] of [
      ['in_approval', false, r.notVerifiable.signed, 'signed'],
      ['evaluated', true, r.refusals.not_verifiable, 'open'],
    ] as const) {
      await page.route(theCase, async (route) => {
        const real = await route.fetch();
        const read = (await real.json()) as { permissions: object };
        await route.fulfill({ response: real, json: { ...read, state, permissions: { ...read.permissions, evaluate } } });
      });
      await page.goto(tab);
      await expect(page.getByText(r.notVerifiable.title)).toBeVisible();
      await expect(page.getByText(text)).toBeVisible();
      await expect(page.getByRole('link', { name: r.notVerifiable.evaluate })).toHaveCount(evaluate ? 1 : 0);
      await expect(history.getByRole('region', { name: `Aprobado por ${people.approver.name}` })).toBeVisible();
      await capture(page, `review-not-verifiable-${name}`);
      await page.unroute(theCase);
    }
    await page.unroute(review);
    await page.goto(tab);
  });

  await test.step('a reviewer who loses the role while reading: the next order is refused and nothing of the review stays on screen', async () => {
    const { page } = reviewer;
    const history = page.getByRole('region', { name: r.history });
    await expect(history.getByRole('region', { name: `Aprobado por ${people.approver.name}` })).toBeVisible();
    await setRoles(reviewerId, ['org_admin']);
    await history.getByRole('button', { name: fill(r.reports.downloadLabel, { language: NAMES.es }) }).click();
    await expect(page.getByRole('heading', { name: t.app.pageError.forbiddenTitle })).toBeVisible();
    await expect(page.getByText(people.approver.name)).toHaveCount(0);
    await expect(page.getByText(r.history)).toHaveCount(0);
  });

  await test.step('administration reaches nothing of the review or its reports', async () => {
    const { page } = admin;
    for (const path of [`/api/orgs/${slug}/cases/${caseId}/review`, `/api/orgs/${slug}/cases/${caseId}/reports`]) expect((await page.request.get(path)).status()).toBe(403);
  });

  for (const { page, errors } of [operator, admin, reviewer, approver, auditor]) {
    await page.close();
    expect(errors).toEqual([]);
  }
});