import type { CaseAssignee } from '../packages/contracts/src/cases.ts';
import { expect, test, type Page } from '@playwright/test';
import { SYNTHETIC_CASES } from '../apps/server/src/cores/cases/rules/fixtures.ts';
import { addVersion } from '../apps/server/src/cores/documents/testing.ts';
import { openPool, urls } from '../apps/server/src/kernel/testing/db.ts';
import { en } from '../apps/web/src/i18n/en.ts';
import { es } from '../apps/web/src/i18n/es.ts';
import { capture, enrollTotp, grantOperator, mailedLink, newPage, PASSWORD } from './support.ts';

// Stage E4 end to end (T23): the evaluation tab of a submitted case and the terms to pseudonymize.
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
const content = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content;
/** What seedEvaluation cites: the description's first sentence. */
const QUOTE = (content?.event.description as string).split('. ')[0] as string;
const REPORT = `Registro de desviación E4 ${run}.txt`;
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
/**
 * seedEvaluation (cores/evaluations/testing.ts), loaded when the test runs: its imports reach the
 * server's storage module, whose fetch body types clash with the DOM library support.ts references,
 * so it stays out of this program's type check. Its signature, as this test uses it:
 */
type Seed = (appUrl: string, input: { organizationId: string; caseId: string; revisionId: string; userId: string; state: 'completed' | 'outcome_unknown' }) => Promise<unknown>;
const SEED_MODULE = '../apps/server/src/cores/evaluations/testing.ts';
const seedEvaluation: Seed = async (appUrl, input) => ((await import(SEED_MODULE)) as { seedEvaluation: Seed }).seedEvaluation(appUrl, input);
const post = (page: Page, path: string, data: unknown) => page.request.post(path, { data, headers: { origin: ORIGIN } });

/** Accepts the mailed invitation as a new account, enrolls TOTP and lands in the organization. */
async function acceptInvitation(page: Page, email: string, name: string) {
  await page.goto(await mailedLink(email, '/app/invite'));
  await page.getByLabel(t.auth.invite.displayName, { exact: true }).fill(name);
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

/** Switches the interface language in place, as the account menu does. */
async function speak(page: Page, locale: 'es' | 'en') {
  await page.evaluate((l) => {
    localStorage.setItem('mezq.locale', l);
    window.dispatchEvent(new StorageEvent('storage'));
  }, locale);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

const section = (page: Page, name: string) => page.locator('section', { has: page.getByRole('heading', { name, exact: true }) }).last();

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
    await page.getByLabel(t.app.invitations.email, { exact: true }).fill(people.admin.email);
    await page.getByRole('button', { name: t.ops.invite }).click();
    await expect(page.getByRole('status').filter({ hasText: people.admin.email })).toBeVisible();

    await acceptInvitation(admin.page, people.admin.email, people.admin.name);
    for (const [who, role] of [
      [people.reviewer, 'qa_reviewer'],
      [people.approver, 'qa_approver'],
      [people.auditor, 'auditor'],
    ] as const) {
      expect((await post(admin.page, `/api/orgs/${slug}/invitations`, { email: who.email, roles: [role] })).status()).toBe(201);
    }
    await acceptInvitation(reviewer.page, people.reviewer.email, people.reviewer.name);
    await acceptInvitation(approver.page, people.approver.email, people.approver.name);
    await acceptInvitation(auditor.page, people.auditor.email, people.auditor.name);
    orgId = await organizationId();
  });

  await test.step('the reviewer has a submitted case: its report is readable (marked indexed, CAS-D10)', async () => {
    const { page } = reviewer;
    const report = await addVersion(orgId, { state: 'indexed', name: REPORT });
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
    await page.getByRole('link', { name: t.app.cases.tabs.evaluation }).click();
    await expect(page).toHaveURL(new RegExp(`${tab}$`));
    await expect(page.getByRole('heading', { name: v.title })).toBeVisible();
    await expect(page.getByRole('heading', { name: v.emptyTitle })).toBeVisible();
    const launch = page.getByRole('button', { name: v.launch });
    await expect(launch).toBeDisabled();
    await expect(page.getByText(v.aiUnavailable)).toBeVisible();
    await capture(page, 'evaluation-empty');
  });

  await test.step('an order sent anyway (an estimate that still said AI was on) is refused in the dialog, which says why', async () => {
    const { page } = reviewer;
    const estimate = `**/api/orgs/${slug}/cases/${caseId}/evaluations/estimate`;
    await page.route(estimate, async (route) => {
      const real = await route.fetch();
      await route.fulfill({ response: real, json: { ...((await real.json()) as object), aiAvailable: true } });
    });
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
    await page.unroute(estimate);
  });

  await test.step('the assigned approver and the auditor read the tab without asking', async () => {
    for (const { page } of [approver, auditor]) {
      await page.goto(tab);
      await expect(page.getByRole('heading', { name: v.emptyTitle })).toBeVisible();
      await expect(page.getByRole('button', { name: v.launch })).toHaveCount(0);
    }
  });

  await test.step('a completed evaluation: AI band, sections, a rule finding, a citation unfolded with its phrase highlighted, insufficient evidence', async () => {
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'completed' });
    const { page } = reviewer;
    await page.goto(tab);
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();
    for (const name of Object.values(v.sections)) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(page.getByText(t.app.cases.states.evaluated).first()).toBeVisible();
    const classification = section(page, v.sections.classification);
    await expect(classification.getByText(v.values.minor, { exact: true })).toBeVisible();
    // The rule's finding, in the catalog's words, marked as a rule's.
    const effectiveness = section(page, v.sections.effectiveness);
    await expect(effectiveness.getByText(t.app.cases.rules.capa_effectiveness.failed)).toBeVisible();
    await expect(effectiveness.getByText(v.ruleBadge, { exact: true })).toBeVisible();
    await expect(effectiveness.getByText(v.insufficient, { exact: true })).toBeVisible();
    // A downgraded claim shows as insufficient evidence, never its conclusion.
    const impact = section(page, v.sections.impact);
    await expect(impact.getByText(v.insufficientClaim)).toBeVisible();
    await expect(page.getByText('El impacto en otros lotes no está descartado.')).toHaveCount(0);
    // The verified citation, with its note; unfolded, the passage with the quote highlighted.
    await expect(classification.getByText(v.citationNote)).toBeVisible();
    const show = classification.getByRole('button', { name: v.showPassage });
    await show.focus();
    await page.keyboard.press('Enter');
    await expect(classification.getByRole('button', { name: v.hidePassage })).toHaveAttribute('aria-expanded', 'true');
    await expect(classification.locator('mark')).toHaveText(QUOTE);
    await expect(page.getByRole('heading', { name: v.questions })).toBeVisible();
    await capture(page, 'evaluation-result');
  });

  await test.step('an unknown outcome says it may have been charged and asks a reason to run again; the history keeps both', async () => {
    await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewerId, state: 'outcome_unknown' });
    const { page } = reviewer;
    await page.goto(tab);
    await expect(page.getByRole('alert').filter({ hasText: v.outcomeUnknown })).toBeVisible();
    const history = section(page, v.history);
    await expect(history.getByRole('listitem')).toHaveCount(2);
    await expect(history.getByText(v.states.outcome_unknown)).toBeVisible();
    await expect(history.getByText(v.states.completed)).toBeVisible();
    await capture(page, 'evaluation-outcome-unknown');
    await page.getByRole('button', { name: v.rerun }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: v.rerun }).click();
    await expect(dialog.getByText(t.auth.fields.reason)).toBeVisible();
    await capture(page, 'evaluation-rerun-dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('El despliegue cortó la llamada');
    await dialog.getByRole('button', { name: v.rerun }).click();
    await expect(dialog.getByText(v.errors.ai_unavailable)).toBeVisible();
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    // The completed one is still there, one click away.
    await history.getByRole('button', { name: v.show }).click();
    await expect(page.getByRole('note').filter({ hasText: v.aiBand })).toBeVisible();
  });

  await test.step('the same tab in English', async () => {
    const { page } = reviewer;
    const w = en.app.evaluation;
    await page.goto(tab);
    // The shell adopts the account's language once the session is read; switch after that.
    await expect(page.getByRole('heading', { name: v.title })).toBeVisible();
    await speak(page, 'en');
    await expect(page.getByRole('heading', { name: w.title })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: w.outcomeUnknown })).toBeVisible();
    await expect(page.getByRole('button', { name: w.rerun })).toBeVisible();
    await expect(page.getByText(w.aiUnavailable)).toBeVisible();
    await section(page, w.history).getByRole('button', { name: w.show }).click();
    await expect(page.getByRole('note').filter({ hasText: w.aiBand })).toBeVisible();
    await expect(section(page, w.sections.impact).getByText(w.insufficientClaim)).toBeVisible();
    await expect(section(page, w.sections.effectiveness).getByText(en.app.cases.rules.capa_effectiveness.failed)).toBeVisible();
    await section(page, w.sections.classification).getByRole('button', { name: w.showPassage }).click();
    await expect(section(page, w.sections.classification).locator('mark')).toHaveText(QUOTE);
    await expect(section(page, w.sections.classification).getByText(w.citationNote)).toBeVisible();
    await speak(page, 'es');
  });

  await test.step('with the month spent, the tab says so: the operator raises it', async () => {
    expect((await post(operator.page, `/api/ops/organizations/${orgId}/ai-budget`, { monthlyLimitUsd: '0', reason: 'Prueba de presupuesto agotado' })).status()).toBe(200);
    const { page } = reviewer;
    await page.goto(tab);
    await expect(page.getByText(v.budgetExhausted)).toBeVisible();
    await expect(page.getByRole('button', { name: v.launch })).toBeDisabled();
    await capture(page, 'evaluation-budget-exhausted');
  });

  await test.step('administration adds and removes terms with a reason; a reason naming a term is refused, saying which', async () => {
    const { page } = admin;
    const p = t.app.pseudonymTerms;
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
    await speak(page, 'en');
    const q = en.app.pseudonymTerms;
    await expect(page.getByRole('heading', { level: 1, name: q.title })).toBeVisible();
    await page.getByRole('button', { name: fill(q.removeLabel, { term: 'Acme Pharma' }) }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(en.app.reason, { exact: true }).fill('No longer a supplier');
    await dialog.getByRole('button', { name: q.remove }).click();
    await expect(page.getByText(q.removed)).toBeVisible();
    await expect(page.getByRole('list', { name: q.listLabel }).getByRole('listitem')).toHaveText([/Planta Norte/]);
    await speak(page, 'es');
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
