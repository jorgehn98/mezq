import type { CaseAssignee, CaseDetail } from '../packages/contracts/src/cases.ts';
import type { EvaluationDetail, EvaluationState, EvaluationView } from '../packages/contracts/src/evaluations.ts';
import { expect, test, type Page } from '@playwright/test';
import { WITHOUT_EFFECTIVENESS } from '../apps/server/src/cores/cases/rules/fixtures.ts';
import { addVersion } from '../apps/server/src/cores/documents/testing.ts';
import { openPool, urls } from '../apps/server/src/kernel/testing/db.ts';
import { en } from '../apps/web/src/i18n/en.ts';
import { es } from '../apps/web/src/i18n/es.ts';
import { capture, enrollTotp, grantOperator, mailedLink, newPage, PASSWORD } from './support.ts';

// Stage E4 end to end (T23): the evaluation tab of a submitted case and the terms to pseudonymize.
// What only a model could produce (a run that progresses and ends) is simulated over HTTP in one step:
// the order answers 202 and the history and the detail move from queued to generating to completed.
// This server has no OpenRouter key (server-env.ts), so nothing reaches a model: «Evaluate with AI»
// is off with its notice, and an order sent anyway (the dialog opened over an estimate that still
// said AI was on) is refused in the dialog. The results are seeded in the local database with
// seedEvaluation (cores/evaluations/testing.ts), as the worker would leave them: a completed
// evaluation (AI band, sections, a rule's finding, a verified citation and insufficient evidence)
// and one whose outcome is unknown, which asks for a reason to run again. The case is prepared
// through the API with its report marked indexed, as E3 does (CAS-D10). Every page is checked for
// console errors.

const ORIGIN = 'http://localhost:3000';
const run = Date.now().toString(36);
const slug = `e4-${run}`;
const orgName = `Laboratorios E4 ${run}`;
const people = {
  operator: { email: `op4-${run}@e2e.mezq.test`, name: 'Olga Operadora' },
  admin: { email: `admin4-${run}@e2e.mezq.test`, name: 'Adela Admin' },
  reviewer: { email: `reviewer4-${run}@e2e.mezq.test`, name: 'Rita Revisora' },
  approver: { email: `approver4-${run}@e2e.mezq.test`, name: 'Abel Aprobador' },
  auditor: { email: `auditor4-${run}@e2e.mezq.test`, name: 'Aurora Auditora' },
};
const t = es;
const v = t.app.evaluation;
const content = WITHOUT_EFFECTIVENESS;
/** What seedEvaluation cites: the description's first sentence. */
const QUOTE = (content?.event.description as string).split('. ')[0] as string;
const REPORT = `Registro de desviación E4 ${run}.txt`;
const SOP = `SOP-QA-012 Gestión de desviaciones ${run}.txt`;
/** What seedEvaluation cites in the linked report and in ICH Q9 (cores/evaluations/testing.ts). */
const DOCUMENT_QUOTE = 'se detectan cajas con el lote ilegible en la línea 2';
const CORPUS_QUOTE = 'should be commensurate with the level of risk';
/** ICH's attribution as CRP-D2 gives it. */
const ATTRIBUTION = '© ICH. Text extracted and adapted by Mezq (modified) from the EU Step 5 edition published by the European Medicines Agency (© EMA)';
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
/**
 * seedEvaluation (cores/evaluations/testing.ts), loaded when the test runs: its imports reach the
 * server's storage module, whose fetch body types clash with the DOM library support.ts references,
 * so it stays out of this program's type check. Its signature, as this test uses it:
 */
type Seed = (
  appUrl: string,
  input: { organizationId: string; caseId: string; revisionId: string; userId: string; state: 'completed' | 'failed' | 'outcome_unknown'; errorCode?: 'submission_changed' },
) => Promise<{ evaluationId: string }>;
const SEED_MODULE = '../apps/server/src/cores/evaluations/testing.ts';
const addFailedRerun = async (evaluationId: string, requestedBy: string) => ((await import(SEED_MODULE)) as { addFailedRerun: (evaluationId: string, requestedBy: string) => Promise<void> }).addFailedRerun(evaluationId, requestedBy);
const seedEvaluation: Seed = async (appUrl, input) => ((await import(SEED_MODULE)) as { seedEvaluation: Seed }).seedEvaluation(appUrl, input);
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

/** The organization's id, read on the local stack (the API names it by slug). */
async function organizationId(): Promise<string> {
  const pool = openPool(urls.admin, 1);
  try {
    const { rows } = await pool.query<{ id: string }>('select id from organizations.organizations where slug = $1', [slug]);
    return rows[0]?.id as string;
  } finally {
    await pool.end();
  }
}

/**
 * The only step outside the app for a lost role: another administrator would change it; here the
 * membership's roles are set on the local stack.
 */
async function setRoles(userId: string, roles: string[]) {
  const pool = openPool(urls.admin, 1);
  try {
    await pool.query('update organizations.memberships set roles = $3 where organization_id = $1 and user_id = $2', [await organizationId(), userId, roles]);
  } finally {
    await pool.end();
  }
}

/** Switches the interface language in place, as the account menu does. */
async function speak(page: Page, locale: 'es' | 'en') {
  await page.evaluate((l) => {
    localStorage.setItem('mezq.locale', l);
    window.dispatchEvent(new StorageEvent('storage'));
  }, locale);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

const section = (page: Page, name: string) => page.locator('section', { has: page.getByRole('heading', { name, exact: true }) }).last();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** «Show» in the history, named by its evaluation's state and date: the one in `state`. */
const showEvaluation = (page: Page, messages: typeof es, state: EvaluationState) =>
  page.getByRole('button', { name: new RegExp(`\\(${escape(messages.app.evaluation.states[state])}\\)$`) });
/** The view's one live region. */
const announced = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });
/** Answers the estimate as a server with AI would, over the real budget: the buttons that need AI are on. */
async function withAi(page: Page) {
  const estimate = `**/api/orgs/${slug}/cases/*/evaluations/estimate`;
  await page.route(estimate, async (route) => {
    const real = await route.fetch();
    await route.fulfill({ response: real, json: { ...((await real.json()) as object), aiAvailable: true } });
  });
  return () => page.unroute(estimate);
}

test.use({ actionTimeout: 30_000 });

test('E4: the evaluation tab (launch, result, unknown outcome, rerun, history) and the terms to pseudonymize, in Spanish and English', async ({ browser }) => {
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
  });

  await test.step('the reviewer has a submitted case: its report is readable (marked indexed, CAS-D10)', async () => {
    const { page } = reviewer;
    const report = await addVersion(orgId, { state: 'indexed', name: REPORT });
    // A current SOP of the library, which the seeded evaluation cites.
    await addVersion(orgId, { state: 'indexed', name: SOP, kind: 'sop' });
    const assignees = (await (await page.request.get(`/api/orgs/${slug}/cases/assignees`)).json()) as { items: CaseAssignee[] };
    const approverId = assignees.items.find((a) => a.displayName === people.approver.name)?.userId;
    const created = await post(page, `/api/orgs/${slug}/cases`, { content, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: approverId });
    expect(created.status()).toBe(201);
    ({ caseId, revisionId } = (await created.json()) as { caseId: string; revisionId: string });
    const submitted = await post(page, `/api/orgs/${slug}/cases/${caseId}/submit`, { expectedHeadRevisionId: revisionId });
    expect(((await submitted.json()) as { outcome: string }).outcome).toBe('submitted');
    reviewerId = ((await (await page.request.get('/api/auth/session')).json()) as { user: { id: string } }).user.id;
    tab = `/app/o/${slug}/cases/${caseId}/evaluation`;
  });

  await test.step('a ready case shows «Evaluate with AI», off with its notice: this server has no AI', async () => {
    const { page } = reviewer;
    await page.goto(`/app/o/${slug}/cases/${caseId}`);
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${tab}$`));
    await expect(page.getByRole('heading', { name: v.title })).toBeVisible();
    await expect(page.getByRole('heading', { name: v.emptyTitle })).toBeVisible();
    const launch = page.getByRole('button', { name: v.launch });
    await expect(launch).toBeDisabled();
    await expect(page.getByText(v.aiUnavailable)).toBeVisible();
    await expect(launch).toHaveAccessibleDescription(v.aiUnavailable);
    await capture(page, 'evaluation-empty');
  });

  await test.step('an order sent anyway (an estimate that still said AI was on) is refused in the dialog, which says why', async () => {
    const { page } = reviewer;
    const off = await withAi(page);
    await page.reload();
    const launch = page.getByRole('button', { name: v.launch });
    await expect(launch).toBeEnabled();
    await launch.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(fill(v.launchTitle, { reference: 'DEV-0001' }))).toBeVisible();
    await expect(dialog.getByText(v.reservation)).toBeVisible();
    await expect(dialog.getByText(v.remaining)).toBeVisible();
    // No evaluation of this revision yet: no reason asked.
    await expect(dialog.getByLabel(t.app.reason, { exact: true })).toHaveCount(0);
    await capture(page, 'evaluation-launch-dialog');
    await dialog.getByRole('button', { name: v.launch }).click();
    await expect(dialog.getByText(v.errors.ai_unavailable)).toBeVisible();
    await capture(page, 'evaluation-launch-refused');
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    await off();
  });

  await test.step('the assigned approver and the auditor read the tab without asking', async () => {
    for (const { page } of [approver, auditor]) {
      await page.goto(tab);
      await expect(page.getByRole('heading', { name: v.emptyTitle })).toBeVisible();
      await expect(page.getByRole('button', { name: v.launch })).toHaveCount(0);
    }
  });

  await test.step('a completed evaluation: AI band, sections, a rule finding, citations of the case, a linked document, an SOP and ICH, insufficient evidence', async () => {
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'completed' });
    const { page } = reviewer;
    await page.goto(tab);
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();
    for (const name of Object.values(v.sections)) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(page.getByText(t.app.cases.states.evaluated).first()).toBeVisible();
    const classification = section(page, v.sections.classification);
    await expect(classification.getByText(v.values.minor, { exact: true })).toBeVisible();
    // The rule's finding, in the catalog's words, marked as a rule's, under the model's own verdict on the section.
    const effectiveness = section(page, v.sections.effectiveness);
    await expect(effectiveness.getByText(t.app.cases.rules.capa_effectiveness.failed)).toBeVisible();
    await expect(effectiveness.getByText(v.ruleBadge, { exact: true })).toBeVisible();
    await expect(effectiveness.getByText(v.insufficient, { exact: true })).toBeVisible();
    await expect(effectiveness.getByText(v.insufficientSection)).toBeVisible();
    // A downgraded claim shows as insufficient evidence, never its conclusion.
    const impact = section(page, v.sections.impact);
    await expect(impact.getByText(v.insufficientClaim)).toBeVisible();
    // The section already says it: the claim under it does not repeat the chips.
    await expect(impact.getByText(v.insufficient, { exact: true })).toHaveCount(1);
    await expect(page.getByText('El impacto en otros lotes no está descartado.')).toHaveCount(0);
    // The verified citation, between the language's quotes, with its note; unfolded, the passage with the quote highlighted.
    await expect(classification.getByText(fill(v.quoted, { text: QUOTE }))).toBeVisible();
    await expect(classification.getByText(v.citationNote)).toBeVisible();
    const show = classification.getByRole('button', { name: v.showPassage });
    await show.focus();
    await page.keyboard.press('Enter');
    await expect(classification.getByRole('button', { name: v.hidePassage })).toHaveAttribute('aria-expanded', 'true');
    await expect(classification.locator('mark')).toHaveText(QUOTE);
    // The passage handles (P001…) are internal: never shown.
    await expect(page.getByText(/\bP\d{3}\b/)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: v.questions })).toBeVisible();
    await capture(page, 'evaluation-result');

    // A linked document: its role, name, version, section and page.
    const missing = section(page, v.sections.missing_evidence);
    await expect(missing.getByText(`${t.app.cases.documents.roles.deviation_report} · ${REPORT} · ${fill(v.anchorVersion, { number: 1 })} · 2 Descripción · ${fill(v.anchorPages, { pages: '2' })}`)).toBeVisible();
    await missing.getByRole('button', { name: v.showPassage }).click();
    await expect(missing.locator('mark')).toHaveText(DOCUMENT_QUOTE);
    await missing.scrollIntoViewIfNeeded();
    await capture(page, 'evaluation-citation-document');
    // An SOP of the library and ICH Q9 with its attribution, in the CAPA section.
    const capa = section(page, v.sections.capa);
    await expect(capa.getByText(v.values.partially_adequate, { exact: true })).toBeVisible();
    await expect(capa.getByText(`${v.anchorSop} · ${SOP} · ${fill(v.anchorVersion, { number: 1 })} · 5 Evaluación`)).toBeVisible();
    await expect(capa.getByText(fill(v.anchorCorpus, { code: 'ICH-Q9', title: 'Quality Risk Management', edition: 'R1 (2023)', state: t.corpus.regulatory.current }))).toBeVisible();
    await expect(capa.getByText(fill(v.attribution, { text: ATTRIBUTION }))).toBeVisible();
    await expect(capa.getByText(v.adaptedExtract, { exact: true })).toBeVisible();
    await capa.getByRole('button', { name: v.showPassage }).last().click();
    await expect(capa.locator('mark')).toHaveText(CORPUS_QUOTE);
    await capa.scrollIntoViewIfNeeded();
    await capture(page, 'evaluation-citation-corpus');
  });

  await test.step('each linked document the model did not read whole is named, with what it missed; none when it read them all', async () => {
    const { page } = reviewer;
    const notice = page.getByRole('region', { name: v.notRead.title });
    await expect(notice).toHaveCount(0);
    const detail = (url: URL) => /\/evaluations\/[0-9a-f-]{36}$/.test(url.pathname);
    await page.route(detail, async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as EvaluationDetail;
      const [report] = body.documents as [EvaluationDetail['documents'][number]];
      const documents: EvaluationDetail['documents'] = [
        { ...report, entered: 'partial', pagesWithoutText: [2, 3, 4, 9] },
        { ...report, versionId: '00000000-0000-4000-8000-000000000001', name: 'Registro de lote.pdf', number: 2, entered: 'omitted', pagesWithoutText: [] },
        { ...report, versionId: '00000000-0000-4000-8000-000000000002', name: 'Informe leído.pdf', entered: 'whole', pagesWithoutText: [] },
      ];
      await route.fulfill({ response: real, json: { ...body, documents } });
    });
    await page.reload();
    const items = notice.getByRole('listitem');
    await expect(items).toHaveCount(2);
    await expect(items.first()).toContainText(REPORT);
    await expect(items.first()).toContainText(v.notRead.partial);
    await expect(items.first()).toContainText(fill(v.notRead.pages.other, { pages: '2–4 y 9' }));
    await expect(items.last()).toContainText('Registro de lote.pdf');
    await expect(items.last()).toContainText(v.notRead.omitted);
    await capture(page, 'evaluation-not-read-whole');
    await page.unroute(detail);
    await page.reload();
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();
    await expect(notice).toHaveCount(0);
  });

  await test.step('a proposal that conflicts with a finding of high severity keeps its value and says so', async () => {
    const { page } = reviewer;
    await expect(page.getByText(v.recommendationConflict)).toHaveCount(0);
    // The server's own answer, with the proposal and the notice it derives (EVL-D5).
    const detail = (url: URL) => /\/evaluations\/[0-9a-f-]{36}$/.test(url.pathname);
    await page.route(detail, async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as EvaluationDetail;
      const sections = body.sections.map((s) => (s.section === 'recommendation' ? { ...s, status: 'assessed' as const, value: 'complete_for_qa_decision' } : s));
      await route.fulfill({ response: real, json: { ...body, sections, recommendationConflict: true } });
    });
    await page.reload();
    const recommendation = section(page, v.sections.recommendation);
    await expect(recommendation.getByText(v.values.complete_for_qa_decision, { exact: true })).toBeVisible();
    await expect(recommendation.getByText(v.recommendationConflict)).toBeVisible();
    await capture(page, 'evaluation-recommendation-conflict');
    await page.unroute(detail);
    await page.reload();
    // The page read again, whole, before looking for what must not be there.
    await expect(recommendation.getByText(v.insufficientSection)).toBeVisible();
    await expect(page.getByText(v.recommendationConflict)).toHaveCount(0);
  });

  await test.step('an unknown outcome says it may have been charged; «Run again» is off without AI, and asks a reason; the history keeps both', async () => {
    const unknown = await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'outcome_unknown' });
    const { page } = reviewer;
    await page.goto(tab);
    // The case stands on the completed one: it is shown, marked, with a way to the later one that did not complete.
    await expect(section(page, v.history).locator('[aria-current="true"]').getByText(v.current, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: v.showFailed }).click();
    await expect(page.getByText(v.notCurrent)).toBeVisible();
    await expect(page.getByText(v.outcomeUnknown)).toBeVisible();
    // No reservation is pending for this one: no line for it.
    await expect(page.getByText(v.reserved.split('{amount}')[0] as string)).toHaveCount(0);
    const rerun = page.getByRole('button', { name: v.rerun });
    await expect(rerun).toBeDisabled();
    await expect(rerun).toHaveAccessibleDescription(v.aiUnavailable);
    const history = section(page, v.history);
    await expect(history.getByRole('listitem')).toHaveCount(2);
    await expect(history.getByRole('listitem').first()).toHaveAttribute('aria-current', 'true');
    await expect(showEvaluation(page, es, 'completed')).toBeVisible();
    await capture(page, 'evaluation-outcome-unknown');

    const off = await withAi(page);
    await page.reload();
    await page.getByRole('button', { name: v.showFailed }).click();
    await page.getByRole('button', { name: v.rerun }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(v.reservation)).toBeVisible();
    await dialog.getByRole('button', { name: v.rerun }).click();
    await expect(dialog.getByText(t.auth.fields.reason)).toBeVisible();
    await capture(page, 'evaluation-rerun-dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('El despliegue cortó la llamada');
    await dialog.getByRole('button', { name: v.rerun }).click();
    await expect(dialog.getByText(v.errors.ai_unavailable)).toBeVisible();
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    await off();
    // The completed one is still there, one click away.
    await showEvaluation(page, es, 'completed').click();
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();

    // Run again (as a server with AI would leave it): who, when and why.
    await addFailedRerun(unknown.evaluationId, reviewerId);
    await page.reload();
    await page.getByRole('button', { name: v.showFailed }).click();
    const second = history.getByRole('listitem').filter({ hasText: fill(v.run, { number: 2 }) }).last();
    await expect(second.getByText(fill(v.rerunBy, { name: people.reviewer.name, date: '' }).trim())).toBeVisible();
    await expect(second.getByText(fill(v.reasonLine, { reason: 'Seeded rerun for the tests' }))).toBeVisible();
    await capture(page, 'evaluation-reruns');
  });

  await test.step('an evaluation asked for: 202, the case being evaluated, its progress, polling that stops when it ends and when the tab is left (simulated over HTTP)', async () => {
    const { page } = reviewer;
    const base = `/api/orgs/${slug}/cases/${caseId}/evaluations`;
    const casePath = `/api/orgs/${slug}/cases/${caseId}`;
    const history = (await (await page.request.get(`${base}?revisionId=${revisionId}`)).json()) as { items: EvaluationView[] };
    const done = history.items.find((e) => e.state === 'completed') as EvaluationView;
    const template = (await (await page.request.get(`${base}/${done.id}`)).json()) as EvaluationDetail;
    const FAKE = '00000000-0000-4000-8000-0000000000e4';
    let state: EvaluationState = 'queued';
    let asked = false;
    let reads = 0;
    const running = () => asked && !['completed', 'failed', 'outcome_unknown'].includes(state);
    const fakeView = (): EvaluationView => ({ ...done, id: FAKE, state, reason: 'Nueva evaluación de prueba', currentRun: { ...done.currentRun, state } });
    const simulated = (url: URL) => url.pathname === casePath || url.pathname.startsWith(base);
    await page.route(simulated, async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === casePath) {
        // The case as the server leaves it while its evaluation runs: marked, and nobody may ask for another.
        const real = await route.fetch();
        const body = (await real.json()) as CaseDetail;
        return route.fulfill({ response: real, json: { ...body, evaluationInProgress: running(), permissions: { ...body.permissions, evaluate: body.permissions.evaluate && !running() } } });
      }
      if (path === `${base}/estimate`) {
        const real = await route.fetch();
        return route.fulfill({ response: real, json: { ...((await real.json()) as object), aiAvailable: true } });
      }
      if (path === base && request.method() === 'POST') {
        asked = true;
        return route.fulfill({ status: 202, json: { evaluationId: FAKE, created: true } });
      }
      if (path === base && asked) {
        reads += 1;
        const real = await route.fetch();
        const body = (await real.json()) as { items: EvaluationView[] };
        return route.fulfill({ response: real, json: { items: [fakeView(), ...body.items] } });
      }
      if (path === `${base}/${FAKE}`) {
        reads += 1;
        return route.fulfill({ json: { ...template, evaluation: fakeView(), runs: [{ ...template.runs[0], state }] } });
      }
      return route.continue();
    });
    await page.goto(tab);
    await page.getByRole('button', { name: v.launch }).click();
    const dialog = page.getByRole('dialog');
    // The revision has a completed evaluation: a new one needs a reason.
    await expect(dialog.getByText(v.reasonNeeded)).toBeVisible();
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Nueva evaluación de prueba');
    await dialog.getByRole('button', { name: v.launch }).click();
    const progress = page.getByRole('region', { name: v.progressLabel });
    await expect(progress).toBeFocused();
    await expect(progress.locator('[aria-current="step"]')).toContainText(v.step.queued);
    await expect(announced(page, v.announce.launched)).toHaveCount(1);
    // The case says it is being evaluated, and nobody may ask for another meanwhile.
    await expect(page.getByText(t.app.cases.evaluating, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: v.launch })).toHaveCount(0);
    await capture(page, 'evaluation-progress-queued');
    state = 'dispatched';
    await expect(progress.locator('[aria-current="step"]')).toContainText(v.step.dispatched, { timeout: 10_000 });
    await capture(page, 'evaluation-progress-generating');

    // Left: nothing is read while the tab is not shown.
    await page.getByRole('link', { name: t.app.cases.tabs.content, exact: true }).click();
    let before = reads;
    await page.waitForTimeout(7_000);
    expect(reads).toBe(before);
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation, exact: true }).click();
    await expect(progress).toBeVisible();

    // Ended while another evaluation is shown: announced, and the case and its permissions come back.
    await showEvaluation(page, es, 'completed').click();
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();
    state = 'completed';
    await expect(announced(page, v.announce.completed)).toHaveCount(1, { timeout: 10_000 });
    await expect(page.getByText(t.app.cases.evaluating, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: v.launch })).toBeEnabled();
    before = reads;
    await page.waitForTimeout(7_000);
    expect(reads).toBe(before);
    await page.unroute(simulated);
  });

  await test.step('a case that still says it is being evaluated after its history ended is read again once; a refresh that keeps failing is retried only by the user', async () => {
    const { page } = reviewer;
    const casePath = `/api/orgs/${slug}/cases/${caseId}`;
    let caseReads = 0;
    const theCase = (url: URL) => url.pathname === casePath;
    await page.route(theCase, async (route) => {
      caseReads += 1;
      if (caseReads > 1) return route.fulfill({ status: 503, json: { error: 'internal' } });
      const real = await route.fetch();
      return route.fulfill({ response: real, json: { ...((await real.json()) as CaseDetail), evaluationInProgress: true } });
    });
    await page.goto(tab);
    const failed = page.getByRole('alert').filter({ hasText: t.app.pageError.refreshFailed });
    await expect(failed).toBeVisible();
    await page.waitForTimeout(5_000);
    expect(caseReads).toBe(2);
    await failed.getByRole('button', { name: t.app.retry }).click();
    await expect.poll(() => caseReads).toBe(3);
    await page.waitForTimeout(3_000);
    expect(caseReads).toBe(3);
    await page.unroute(theCase);
  });

  await test.step('an older answer of the case that arrives after the history has ended is reconciled: the case is not left being evaluated', async () => {
    const { page } = reviewer;
    const base = `/api/orgs/${slug}/cases/${caseId}/evaluations`;
    const casePath = `/api/orgs/${slug}/cases/${caseId}`;
    const history = (await (await page.request.get(`${base}?revisionId=${revisionId}`)).json()) as { items: EvaluationView[] };
    const done = history.items.find((e) => e.state === 'completed') as EvaluationView;
    const template = (await (await page.request.get(`${base}/${done.id}`)).json()) as EvaluationDetail;
    const FAKE = '00000000-0000-4000-8000-0000000000e5';
    const finished: EvaluationView = { ...done, id: FAKE, reason: 'Evaluación que termina enseguida' };
    let asked = false;
    let caseReads = 0;
    let historyServed!: () => void;
    const served = new Promise<void>((resolve) => (historyServed = resolve));
    const simulated = (url: URL) => url.pathname === casePath || url.pathname.startsWith(base);
    await page.route(simulated, async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === casePath && asked) {
        caseReads += 1;
        const real = await route.fetch();
        const body = (await real.json()) as CaseDetail;
        if (caseReads === 1) {
          // The case's first answer after the order left the server before the run ended, and arrives
          // after the history that already shows it ended.
          await served;
          await new Promise((resolve) => setTimeout(resolve, 500));
          return route.fulfill({ response: real, json: { ...body, evaluationInProgress: true, permissions: { ...body.permissions, evaluate: false } } });
        }
        return route.fulfill({ response: real, json: body });
      }
      if (path === `${base}/estimate`) {
        const real = await route.fetch();
        return route.fulfill({ response: real, json: { ...((await real.json()) as object), aiAvailable: true } });
      }
      if (path === base && request.method() === 'POST') {
        asked = true;
        return route.fulfill({ status: 202, json: { evaluationId: FAKE, created: true } });
      }
      if (path === base && asked) {
        const real = await route.fetch();
        const body = (await real.json()) as { items: EvaluationView[] };
        await route.fulfill({ response: real, json: { items: [finished, ...body.items] } });
        historyServed();
        return;
      }
      if (path === `${base}/${FAKE}`) return route.fulfill({ json: { ...template, evaluation: finished } });
      return route.continue();
    });
    await page.goto(tab);
    await page.getByRole('button', { name: v.launch }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Evaluación que termina enseguida');
    await dialog.getByRole('button', { name: v.launch }).click();
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();
    // The late answer said «being evaluated»; the page reads the case again and it is not.
    await expect.poll(() => caseReads).toBeGreaterThanOrEqual(2);
    await expect(page.getByText(t.app.cases.evaluating, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: v.launch })).toBeEnabled();
    // Reconciled once: nothing more is read for it.
    const reads = caseReads;
    await page.waitForTimeout(4_000);
    expect(caseReads).toBe(reads);
    await page.unroute(simulated);
  });

  await test.step('a failed evaluation says what happened and what to do; «Run again» stays off without AI', async () => {
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'failed' });
    const { page } = reviewer;
    await page.goto(tab);
    await page.getByRole('button', { name: v.showFailed }).click();
    await expect(page.getByText(v.failed)).toBeVisible();
    await expect(page.getByText(v.errors.unavailable)).toBeVisible();
    await expect(page.getByRole('button', { name: v.rerun })).toBeDisabled();
    await capture(page, 'evaluation-failed');
  });

  await test.step('the same tab in English', async () => {
    const { page } = reviewer;
    const w = en.app.evaluation;
    await page.goto(tab);
    // The shell adopts the account's language once the session is read; switch after that.
    await expect(page.getByRole('heading', { name: v.title })).toBeVisible();
    await speak(page, 'en');
    await expect(page.getByRole('heading', { name: w.title })).toBeVisible();
    await page.getByRole('button', { name: w.showFailed }).click();
    await expect(page.getByText(w.errors.unavailable)).toBeVisible();
    await expect(page.getByRole('button', { name: w.rerun })).toBeDisabled();
    await expect(page.getByText(w.aiUnavailable)).toBeVisible();
    await showEvaluation(page, en, 'outcome_unknown').click();
    // Said of the evaluation, and again of its first run in the history.
    await expect(page.getByText(w.outcomeUnknown).first()).toBeVisible();
    await showEvaluation(page, en, 'completed').click();
    await expect(page.getByRole('note').filter({ hasText: w.aiBand })).toBeVisible();
    await expect(section(page, w.sections.impact).getByText(w.insufficientClaim)).toBeVisible();
    await expect(section(page, w.sections.effectiveness).getByText(w.insufficientSection)).toBeVisible();
    await expect(section(page, w.sections.effectiveness).getByText(en.app.cases.rules.capa_effectiveness.failed)).toBeVisible();
    const classification = section(page, w.sections.classification);
    await expect(classification.getByText(fill(w.quoted, { text: QUOTE }))).toBeVisible();
    await classification.getByRole('button', { name: w.showPassage }).click();
    await expect(classification.locator('mark')).toHaveText(QUOTE);
    await expect(classification.getByText(w.citationNote)).toBeVisible();
    await expect(section(page, w.sections.capa).getByText(fill(w.attribution, { text: ATTRIBUTION }))).toBeVisible();
    await speak(page, 'es');
  });

  await test.step('an evaluation whose case was submitted again says to ask for a new one, and offers no rerun', async () => {
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'failed', errorCode: 'submission_changed' });
    const { page } = reviewer;
    await page.goto(tab);
    await page.getByRole('button', { name: v.showFailed }).click();
    await expect(page.getByText(v.errors.submission_changed)).toBeVisible();
    await expect(page.getByRole('button', { name: v.rerun })).toHaveCount(0);
  });

  await test.step('with the month spent, the tab says so: the operator raises it', async () => {
    expect((await post(operator.page, `/api/ops/organizations/${orgId}/ai-budget`, { monthlyLimitUsd: '0', reason: 'Prueba de presupuesto agotado' })).status()).toBe(200);
    const { page } = reviewer;
    await page.goto(tab);
    await expect(page.getByText(v.budgetExhausted)).toBeVisible();
    await expect(page.getByRole('button', { name: v.launch })).toBeDisabled();
    await capture(page, 'evaluation-budget-exhausted');
  });

  await test.step('administration adds and removes terms with a reason; a reason naming a term is refused, saying which; a change made meanwhile is caught', async () => {
    const { page } = admin;
    const p = t.app.pseudonymTerms;
    const url = `/api/orgs/${slug}/ai/pseudonym-terms`;
    await page.goto(`/app/o/${slug}`);
    await page.getByRole('link', { name: t.app.nav.pseudonymTerms }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: p.title })).toBeVisible();
    await expect(page.getByRole('heading', { name: p.emptyTitle })).toBeVisible();
    await capture(page, 'pseudonym-terms-empty');
    const term = page.getByLabel(p.term, { exact: true });
    await page.getByRole('button', { name: p.add }).click();
    await expect(page.getByText(p.termRequired)).toBeVisible();
    for (const [name, reason] of [
      ['Acme Pharma', 'Nombre del proveedor del cliente'],
      ['Planta Norte', 'Añado planta norte'],
    ] as const) {
      await term.fill(name);
      await page.getByRole('button', { name: p.add }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText(fill(p.addTitle, { term: name }))).toBeVisible();
      await dialog.getByLabel(t.app.reason, { exact: true }).fill(reason);
      await dialog.getByRole('button', { name: p.add }).click();
      if (name === 'Planta Norte') {
        // The reason goes to the trail, which auditors read: it may not name a term.
        await expect(dialog.getByText(fill(p.reasonNamesTerm, { term: name }))).toBeVisible();
        await capture(page, 'pseudonym-terms-reason-refused');
        await dialog.getByLabel(t.app.reason, { exact: true }).fill('Segundo nombre del cliente');
        await dialog.getByRole('button', { name: p.add }).click();
      }
      await expect(page.getByText(p.added)).toBeVisible();
    }
    const list = page.getByRole('list', { name: p.listLabel });
    await expect(list.getByRole('listitem')).toHaveText([/Acme Pharma/, /Planta Norte/]);
    await capture(page, 'pseudonym-terms');

    // Someone else changes the list while the dialog is open: the change is refused, said, and the list read again.
    await page.getByRole('button', { name: fill(p.removeLabel, { term: 'Acme Pharma' }) }).click();
    const read = (await (await page.request.get(url)).json()) as { terms: string[]; sha256: string };
    const other = await page.request.put(url, { data: { terms: [...read.terms, 'Laboratorio Sur'], reason: 'Tercer nombre del cliente', expectedSha256: read.sha256 }, headers: { origin: ORIGIN } });
    expect(other.status()).toBe(200);
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Ya no es proveedor');
    await dialog.getByRole('button', { name: p.remove }).click();
    await expect(dialog.getByText(p.changed)).toBeVisible();
    // Behind the modal dialog the page is out of the accessibility tree: read the list by its markup.
    await expect(page.locator(`ul[aria-label="${p.listLabel}"] > li`)).toHaveText([/Acme Pharma/, /Laboratorio Sur/, /Planta Norte/]);
    await capture(page, 'pseudonym-terms-conflict');
    await dialog.getByRole('button', { name: p.remove }).click();
    await expect(page.getByText(p.removed)).toBeVisible();
    await expect(list.getByRole('listitem')).toHaveText([/Laboratorio Sur/, /Planta Norte/]);

    await speak(page, 'en');
    const q = en.app.pseudonymTerms;
    await expect(page.getByRole('heading', { level: 1, name: q.title })).toBeVisible();
    await page.getByRole('button', { name: fill(q.removeLabel, { term: 'Laboratorio Sur' }) }).click();
    const englishDialog = page.getByRole('dialog');
    await englishDialog.getByLabel(en.app.reason, { exact: true }).fill('No longer needed');
    await englishDialog.getByRole('button', { name: q.remove }).click();
    await expect(page.getByText(q.removed)).toBeVisible();
    await expect(page.getByRole('list', { name: q.listLabel }).getByRole('listitem')).toHaveText([/Planta Norte/]);
    await speak(page, 'es');
  });

  await test.step('an administrator who leaves the page, loses the role and comes back sees nothing of the terms, not even from the cache', async () => {
    const { page } = admin;
    const p = t.app.pseudonymTerms;
    const adminId = ((await (await page.request.get('/api/auth/session')).json()) as { user: { id: string } }).user.id;
    await expect(page.getByRole('list', { name: p.listLabel }).getByRole('listitem')).toHaveText([/Planta Norte/]);
    await page.getByRole('link', { name: t.app.nav.myWork }).first().click();
    await setRoles(adminId, ['auditor']);
    // Back through the navigation, whose roles are still the cached ones; the read fails on the network first.
    const termsApi = `**/api/orgs/${slug}/ai/pseudonym-terms`;
    await page.route(termsApi, (route) => route.abort());
    await page.getByRole('link', { name: t.app.nav.pseudonymTerms }).first().click();
    await expect(page.getByRole('heading', { name: t.app.pageError.errorTitle })).toBeVisible();
    await expect(page.getByText('Planta Norte')).toHaveCount(0);
    await page.unroute(termsApi);
    await page.getByRole('button', { name: t.app.pageError.retry }).click();
    await expect(page.getByRole('heading', { name: t.app.pageError.forbiddenTitle })).toBeVisible();
    await expect(page.getByText('Planta Norte')).toHaveCount(0);
  });

  await test.step('an administrator who loses the role while the page is open: the change is refused and nothing of the terms stays on screen', async () => {
    const { page } = admin;
    const p = t.app.pseudonymTerms;
    const adminId = ((await (await page.request.get('/api/auth/session')).json()) as { user: { id: string } }).user.id;
    await setRoles(adminId, ['org_admin']);
    await page.goto(`/app/o/${slug}/pseudonym-terms`);
    await expect(page.getByRole('list', { name: p.listLabel }).getByRole('listitem')).toHaveText([/Planta Norte/]);
    await setRoles(adminId, ['auditor']);
    await page.getByRole('button', { name: fill(p.removeLabel, { term: 'Planta Norte' }) }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Ya no hace falta');
    await dialog.getByRole('button', { name: p.remove }).click();
    await expect(page.getByRole('heading', { name: t.app.pageError.forbiddenTitle })).toBeVisible();
    await expect(page.getByText('Planta Norte')).toHaveCount(0);
    await expect(page.getByRole('link', { name: t.app.nav.pseudonymTerms })).toHaveCount(0);
  });

  await test.step('nobody else reaches the terms', async () => {
    const { page } = reviewer;
    await page.goto(`/app/o/${slug}`);
    await expect(page.getByRole('link', { name: t.app.nav.pseudonymTerms })).toHaveCount(0);
    await page.goto(`/app/o/${slug}/pseudonym-terms`);
    await expect(page.getByRole('heading', { name: t.app.pageError.forbiddenTitle })).toBeVisible();
    await expect(page.getByText('Planta Norte')).toHaveCount(0);
  });

  for (const { page, errors } of [operator, admin, reviewer, approver, auditor]) {
    await page.close();
    expect(errors).toEqual([]);
  }
});
