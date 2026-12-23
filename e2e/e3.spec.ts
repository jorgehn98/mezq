import type { DocumentSummary } from '../packages/contracts/src/documents.ts';
import type { Page as ApiPage } from '../packages/contracts/src/orgs.ts';
import { expect, test, type Page } from '@playwright/test';
import { openPool, urls } from '../apps/server/src/kernel/testing/db.ts';
import { en } from '../apps/web/src/i18n/en.ts';
import { es } from '../apps/web/src/i18n/es.ts';
import { capture, enrollTotp, expectFitsPhone, grantOperator, mailedLink, newPage, PASSWORD } from './support.ts';

// Stage E3 end to end (T19): a reviewer creates a deviation case, links its deviation report from
// the library by role, completes the sections, and the readiness panel and the submission block
// while a rule fails (SC-10). Once the report is readable the same revision is submitted; the
// assigned approver reads it only; the reviewer reopens it with a reason, saves over a stale head
// and sees the conflict, and the history and the case's audit trail show what happened. The
// library marks an SOP. Every page is checked for console errors.
//
// This server has no OpenRouter key (server-env.ts): a version's indexing ends visibly failed
// (indexing_unavailable, DOC-D9), which the documents_ready rule blocks. To cover the submission that
// passes, the test marks the report's version indexed in the local database, as a successful indexing
// would (markIndexed): the only step that does not go through the app.

const ORIGIN = 'http://localhost:3000';
const run = Date.now().toString(36);
const slug = `e3-${run}`;
const orgName = `Laboratorios E3 ${run}`;
const people = {
  operator: { email: `op3-${run}@e2e.mezq.test`, name: 'Óscar Operador' },
  admin: { email: `admin3-${run}@e2e.mezq.test`, name: 'Adela Admin' },
  reviewer: { email: `reviewer3-${run}@e2e.mezq.test`, name: 'Rita Revisora' },
  approver: { email: `approver3-${run}@e2e.mezq.test`, name: 'Abel Aprobador' },
};
const t = es;
const c = t.app.cases;
const REPORT = `Registro de desviación DEV-CLI-${run}.txt`;
const SOP = `SOP-QA-012 Gestión de desviaciones ${run}.txt`;
const TITLE = 'Etiqueta con el lote ilegible en la línea 3';
/** A calendar day `offset` days from today (UTC): the case's dates stay before the submission. */
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
const json = (status: number, error: string) => ({ status, contentType: 'application/json', body: JSON.stringify({ error }) });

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

/**
 * The test-only step (see the header): the version's indexing failed for want of an OpenRouter key;
 * it is marked indexed, as a successful indexing leaves it. The URL is the local stack's (checked).
 */
async function markIndexed(versionId: string) {
  const pool = openPool(urls.admin, 1);
  try {
    // Only the failure this server gives for want of a key: anything else is a real failure to look at.
    const updated = await pool.query(
      "update documents.versions set state = 'indexed', failure_code = null, failed_stage = null where id = $1 and state = 'failed' and failed_stage = 'index' and failure_code = 'indexing_unavailable'",
      [versionId],
    );
    expect(updated.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

/** The latest version of the library document called `name`, read through the API as the page's user. */
async function latestVersion(page: Page, name: string) {
  const list = (await (await page.request.get(`/api/orgs/${slug}/documents`)).json()) as ApiPage<DocumentSummary>;
  const doc = list.items.find((d) => d.name === name);
  if (!doc) throw new Error(`no document ${name}`);
  return doc.latest.id;
}

const section = (page: Page, name: string) => page.locator('section', { has: page.getByRole('heading', { name, exact: true }) });
const readiness = (page: Page) => section(page, c.readiness.title);
const pickDate = (page: Page, label: string, value: string) => page.getByLabel(label, { exact: true }).fill(value);

// An action that cannot happen fails here, not at the run's ten-minute limit.
test.use({ actionTimeout: 30_000 });

test('E3: a deviation case from creation to submission, reopening, conflict and history', async ({ browser }) => {
  const operator = await newPage(browser);
  const admin = await newPage(browser);
  const reviewer = await newPage(browser);
  const approver = await newPage(browser);
  let caseUrl = '';
  let reportVersion = '';

  await test.step('the operator creates the organization and invites its administrator', async () => {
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
  });

  await test.step('the administrator joins and invites a reviewer and an approver; administration sees no cases', async () => {
    const { page } = admin;
    await acceptInvitation(page, people.admin.email, people.admin.name);
    for (const [who, role] of [
      [people.reviewer, t.app.roles.qa_reviewer],
      [people.approver, t.app.roles.qa_approver],
    ] as const) {
      await page.goto(`/app/o/${slug}/invitations`);
      await page.getByLabel(t.app.invitations.name, { exact: true }).fill(who.name);
      await page.getByLabel(t.app.invitations.email, { exact: true }).fill(who.email);
      await page.getByLabel(role, { exact: true }).check();
      await page.getByRole('button', { name: t.app.invitations.send }).click();
      await expect(page.getByRole('status').filter({ hasText: who.email })).toBeVisible();
    }
    await expect(page.getByRole('link', { name: t.app.nav.cases })).toHaveCount(0);
    await page.goto(`/app/o/${slug}/cases`);
    await expect(page.getByRole('heading', { name: t.app.pageError.forbiddenTitle })).toBeVisible();
    await acceptInvitation(reviewer.page, people.reviewer.email, people.reviewer.name);
    await acceptInvitation(approver.page, people.approver.email, people.approver.name);
  });

  await test.step('the reviewer uploads the deviation report and an SOP, and marks the SOP (DOC-D10)', async () => {
    const { page } = reviewer;
    await page.getByRole('link', { name: t.app.nav.documents }).first().click();
    const picker = page.locator('input[type=file]');
    await picker.setInputFiles({ name: REPORT, mimeType: 'text/plain', buffer: Buffer.from(`Registro de desviación ${run}\nEtiqueta ilegible en el lote L-2291, línea 3.\n`) });
    await picker.setInputFiles({ name: SOP, mimeType: 'text/plain', buffer: Buffer.from('SOP-QA-012\nGestión de desviaciones: registro, evaluación del impacto y CAPA.\n') });
    // Without an OpenRouter key the indexing fails visibly (DOC-D9).
    for (const name of [REPORT, SOP]) await expect(page.getByRole('row').filter({ hasText: name }).getByText(t.app.documents.states.failed)).toBeVisible({ timeout: 90_000 });
    await page.getByRole('link', { name: SOP }).click();
    await expect(page.getByText(t.app.documents.kindOther)).toBeVisible();
    await page.getByRole('button', { name: t.app.documents.markSop }).click();
    await expect(page.getByText(t.app.documents.kindChanged)).toBeVisible();
    await expect(page.getByText(t.app.documents.kindSop)).toBeVisible();
    await capture(page, 'document-sop');
    await page.locator('#main').getByRole('link', { name: t.app.documents.back }).click();
    await expect(page.getByRole('row').filter({ hasText: SOP }).getByText(t.app.documents.kinds.sop, { exact: true })).toBeVisible();
    await capture(page, 'documents-sop');
    await expectFitsPhone(page);
    reportVersion = await latestVersion(page, REPORT);
  });

  await test.step('the reviewer creates a case with its approver; readiness blocks it from the start', async () => {
    const { page } = reviewer;
    await page.getByRole('link', { name: t.app.nav.cases }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: c.title })).toBeVisible();
    await expect(page.getByRole('heading', { name: c.emptyTitle })).toBeVisible();
    await capture(page, 'cases-empty');
    await page.getByRole('link', { name: c.new }).click();
    await page.getByLabel(c.fields['header.title'], { exact: true }).fill(TITLE);
    await page.getByLabel(c.fields['header.externalReference'], { exact: true }).fill(`DEV-CLI-${run}`);
    await page.getByLabel(c.approver, { exact: true }).selectOption({ label: people.approver.name });
    await capture(page, 'case-new');
    await page.getByRole('button', { name: c.create }).click();
    await expect(page.getByRole('heading', { level: 1, name: TITLE })).toBeVisible();
    await expect(page.getByText(fill(c.headerLine, { reference: 'DEV-0001', number: 1, state: c.states.draft }))).toBeVisible();
    caseUrl = new URL(page.url()).pathname;
    const blocking = readiness(page).getByRole('list', { name: c.readiness.blocking });
    await expect(blocking.getByText(fill(c.rules.required_fields.failed, { target: c.fields['event.description'] }))).toBeVisible();
    await expect(blocking.getByText(c.rules.deviation_report.failed)).toBeVisible();
  });

  await test.step('the editor asks for each CAPA action’s status, then saves revision 2 with the report linked', async () => {
    const { page } = reviewer;
    await pickDate(page, c.fields['event.occurredOn'], day(-6));
    await pickDate(page, c.fields['event.detectedOn'], day(-5));
    await pickDate(page, c.fields['event.recordedOn'], day(-5));
    await page.getByLabel(c.fields['event.detectionMethod'], { exact: true }).selectOption({ label: c.options.detectionMethods.in_process_control });
    await page.getByLabel(c.fields['event.areaOrProcess'], { exact: true }).fill('Acondicionamiento, línea 3');
    await page.getByLabel(c.fields['event.description'], { exact: true }).fill('Durante el control en proceso se detectan etiquetas con el número de lote ilegible.');
    await page.getByRole('button', { name: c.addRow['event.immediateActions'] }).click();
    const action = page.getByRole('group', { name: fill(c.rows['event.immediateActions'], { n: 1 }) });
    await action.getByLabel(c.fields['event.immediateActions[].description'], { exact: true }).fill('Línea parada y lote segregado en cuarentena.');
    await action.getByLabel(c.fields['event.immediateActions[].takenOn'], { exact: true }).fill(day(-5));
    await page.getByLabel(c.fields['product.nameOrCode'], { exact: true }).fill('Paracetamol 500 mg comprimidos');
    await page.getByLabel(c.fields['product.affected'], { exact: true }).selectOption({ label: c.options.answers.no });
    await page.getByRole('button', { name: c.addRow['product.batches'] }).click();
    const batch = page.getByRole('group', { name: fill(c.rows['product.batches'], { n: 1 }) });
    await batch.getByLabel(c.fields['product.batches[].lot'], { exact: true }).fill('L-2291');
    await batch.getByLabel(c.fields['product.batches[].status'], { exact: true }).selectOption({ label: c.options.batchStatuses.quarantine });
    await page.getByRole('combobox', { name: c.fields['classification.proposed'], exact: true }).selectOption({ label: c.options.classifications.minor });
    await page.getByLabel(c.fields['classification.justification'], { exact: true }).fill('Lote retenido en planta; sin impacto en el paciente.');
    await page.getByRole('button', { name: c.addRow['capa.actions'] }).click();
    const capa = page.getByRole('group', { name: fill(c.rows['capa.actions'], { n: 1 }) });
    await capa.getByLabel(c.fields['capa.actions[].type'], { exact: true }).selectOption({ label: c.options.capaActionTypes.correction });
    await capa.getByLabel(c.fields['capa.actions[].description'], { exact: true }).fill('Reetiquetar el lote L-2291 tras verificar cada unidad.');
    await capa.getByLabel(c.fields['capa.actions[].ownerFunction'], { exact: true }).fill('Jefe de acondicionamiento');
    await capa.getByLabel(c.fields['capa.actions[].dueOn'], { exact: true }).fill(day(10));

    // No status chosen: the editor refuses to save and takes focus to it (CAS-D6).
    await page.getByRole('button', { name: c.save }).click();
    await expect(page.getByText(c.invalidForm)).toBeVisible();
    const status = capa.getByLabel(c.fields['capa.actions[].status'], { exact: true });
    await expect(status).toBeFocused();
    await expect(capa.getByText(c.statusRequired)).toBeVisible();
    await capture(page, 'case-invalid');
    await status.selectOption({ label: c.options.capaActionStatuses.planned });

    await page.getByRole('button', { name: c.documents.link }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel(c.documents.role, { exact: true })).toHaveValue('deviation_report');
    // Evidence needs its kind, said as such.
    await dialog.getByLabel(c.documents.role, { exact: true }).selectOption({ label: c.documents.roles.evidence });
    await dialog.getByRole('button', { name: c.documents.add, exact: true }).click();
    await expect(dialog.getByText(c.documents.kindRequired)).toBeVisible();
    await dialog.getByLabel(c.documents.role, { exact: true }).selectOption({ label: c.documents.roles.deviation_report });
    // A new search drops the document chosen before: what is linked is always what is seen.
    await dialog.getByLabel(c.documents.document, { exact: true }).selectOption({ label: `${SOP} · SOP` });
    await dialog.getByLabel(c.documents.search, { exact: true }).fill(`DEV-CLI-${run}`);
    await expect(dialog.getByLabel(c.documents.document, { exact: true })).toHaveValue('');
    await dialog.getByRole('button', { name: c.documents.add, exact: true }).click();
    await expect(dialog.getByText(c.documents.documentRequired)).toBeVisible();
    await dialog.getByLabel(c.documents.document, { exact: true }).selectOption({ label: REPORT });
    await expect(dialog.getByLabel(c.documents.version, { exact: true })).toHaveValue(reportVersion);
    // Its version has no text yet: the dialog says it will block the submission.
    await expect(dialog.getByText(fill(c.documents.notReadyVersion, { state: t.app.documents.states.failed }))).toBeVisible();
    await capture(page, 'case-link-dialog');
    await dialog.getByRole('button', { name: c.documents.add, exact: true }).click();
    const documents = section(page, c.sections.documents);
    await expect(documents.getByText(c.documents.roles.deviation_report, { exact: true })).toBeVisible();
    await expect(documents.getByRole('link', { name: new RegExp(REPORT) })).toBeVisible();
    await expect(page.getByText(c.dirty)).toBeVisible();
    // The answer to the save is held back: meanwhile the form is locked, so nothing typed can be lost.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const revisions = `**/api/orgs/${slug}/cases/*/revisions`;
    await page.route(revisions, async (route) => {
      await held;
      await route.continue();
    });
    await page.getByRole('button', { name: c.save }).click();
    await expect(page.getByRole('button', { name: c.saving })).toBeDisabled();
    await expect(page.getByLabel(c.fields['event.areaOrProcess'], { exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: c.addRow['capa.actions'] })).toBeDisabled();
    await capture(page, 'case-saving');
    release();
    await expect(page.getByText(fill(c.saved, { number: 2 }), { exact: true })).toBeVisible();
    await page.unroute(revisions);
    await expect(page.getByLabel(c.fields['event.areaOrProcess'], { exact: true })).toBeEnabled();
    await capture(page, 'case-editor');
  });

  await test.step('the tabs never scroll up and down, and a field reached with Tab is not hidden under the save bar', async () => {
    const { page } = reviewer;
    const tabs = page.getByRole('navigation', { name: c.tabs.label });
    expect(await tabs.evaluate((nav) => nav.scrollHeight - nav.clientHeight)).toBe(0);
    // From the top of the page, Tab moves to a field the window must scroll to: it lands above the bar.
    const from = page.getByLabel(c.fields['investigation.closedOn'], { exact: true });
    await from.focus();
    await page.evaluate(() => window.scrollTo(0, 0));
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      // Read in the page: the focused control and the bar, in window coordinates, at the same moment.
      const { tag, bottom, barTop } = await page.evaluate(() => {
        const focused = document.activeElement as HTMLElement;
        const bar = document.querySelector('[data-save-bar]') as HTMLElement;
        return { tag: focused.tagName, bottom: focused.getBoundingClientRect().bottom, barTop: bar.getBoundingClientRect().top };
      });
      expect(['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON']).toContain(tag);
      expect(bottom).toBeLessThanOrEqual(barTop);
    }
  });

  await test.step('a half-typed date is an error at its field, counts as unsaved and is never saved as blank', async () => {
    const { page } = reviewer;
    let saves = 0;
    const count = (request: { url(): string; method(): string }) => {
      if (request.method() === 'POST' && request.url().endsWith('/revisions')) saves += 1;
    };
    page.on('request', count);
    const closed = page.getByLabel(c.fields['investigation.closedOn'], { exact: true });
    const before = await closed.inputValue();
    await closed.fill('');
    await closed.press('1');
    await page.getByLabel(c.fields['event.areaOrProcess'], { exact: true }).focus();
    await expect(closed).toHaveAccessibleDescription(c.invalidDate);
    await expect(page.getByText(c.dirty)).toBeVisible();
    await page.getByRole('button', { name: c.save }).click();
    await expect(closed).toBeFocused();
    await capture(page, 'case-half-date');
    expect(saves).toBe(0);
    page.off('request', count);
    await closed.fill(before);
    await page.getByLabel(c.fields['event.areaOrProcess'], { exact: true }).focus();
    await expect(page.getByText(c.invalidDate)).toHaveCount(0);
    await expect(page.getByText(c.dirty)).toHaveCount(0);
  });

  await test.step('leaving with unsaved changes asks first, in the app and in the browser', async () => {
    const { page, context } = reviewer;
    const area = page.getByLabel(c.fields['event.areaOrProcess'], { exact: true });
    await area.fill('Acondicionamiento, línea 3 (turno de noche)');
    // The bar says the change is unsaved, over the notice of the last save.
    await expect(page.getByText(c.dirty)).toBeVisible();
    await expect(page.getByText(fill(c.saved, { number: 2 }), { exact: true })).toHaveCount(0);
    await page.getByRole('link', { name: c.tabs.history }).click();
    const leave = page.getByRole('dialog');
    await expect(leave.getByText(t.app.unsaved.title)).toBeVisible();
    await capture(page, 'case-leave-dialog');
    await leave.getByRole('button', { name: t.app.unsaved.stay }).click();
    await expect(page).toHaveURL(new RegExp(`${caseUrl}$`));
    await expect(area).toHaveValue('Acondicionamiento, línea 3 (turno de noche)');
    await page.locator('#main').getByRole('link', { name: c.back }).click();
    await page.getByRole('dialog').getByRole('button', { name: t.app.unsaved.leave }).click();
    await expect(page.getByRole('heading', { level: 1, name: c.title })).toBeVisible();

    // Closing a tab with unsaved changes: the browser asks (beforeunload).
    const other = await context.newPage();
    await other.goto(caseUrl);
    await other.getByLabel(c.fields['event.areaOrProcess'], { exact: true }).fill('Otro cambio');
    const asked = other.waitForEvent('dialog');
    await other.close({ runBeforeUnload: true });
    const dialog = await asked;
    expect(dialog.type()).toBe('beforeunload');
    await dialog.accept();
    await page.goto(caseUrl);
    await expect(page.getByLabel(c.fields['event.areaOrProcess'], { exact: true })).toHaveValue('Acondicionamiento, línea 3');
  });

  await test.step('a linked report that is not indexed blocks the submission (SC-10)', async () => {
    const { page } = reviewer;
    const blocking = readiness(page).getByRole('list', { name: c.readiness.blocking });
    const notReady = fill(c.rules.documents_ready.failed, { target: `${REPORT} · versión 1`, role: c.documents.roles.deviation_report, state: t.app.documents.states.failed });
    await expect(blocking.getByText(notReady)).toBeVisible();
    await expect(blocking.getByRole('listitem')).toHaveCount(1);
    await readiness(page).getByRole('button', { name: c.readiness.submit }).click();
    await expect(page.getByText(c.readiness.blockedNotice)).toBeVisible();
    await expect(page.getByText(fill(c.headerLine, { reference: 'DEV-0001', number: 2, state: c.states.draft }))).toBeVisible();
    await capture(page, 'case-blocked');
  });

  await test.step('once the report is readable, the same revision is submitted', async () => {
    const { page } = reviewer;
    await markIndexed(reportVersion);
    await page.reload();
    await expect(readiness(page).getByText(c.readiness.noBlocking)).toBeVisible();
    await readiness(page).getByRole('button', { name: c.readiness.submit }).click();
    await expect(page.getByText(c.readiness.submitted)).toBeVisible();
    await expect(page.getByText(fill(c.headerLine, { reference: 'DEV-0001', number: 2, state: c.states.ready_for_evaluation }))).toBeVisible();
    await capture(page, 'case-submitted');
    await page.getByRole('link', { name: t.app.nav.myWork }).first().click();
    await expect(page.getByRole('link', { name: TITLE })).toBeVisible();
    await capture(page, 'my-work-cases');
    await expectFitsPhone(page);
    await page.getByRole('link', { name: t.app.nav.cases }).first().click();
    await expect(page.getByRole('row').filter({ hasText: TITLE }).getByText(c.states.ready_for_evaluation)).toBeVisible();
    await capture(page, 'cases');
    await expectFitsPhone(page);
  });

  await test.step('the assigned approver follows the case in «Mi trabajo», reads it only, and may reassign it', async () => {
    const { page } = approver;
    await page.goto(`/app/o/${slug}`);
    const row = page.getByRole('row').filter({ hasText: TITLE });
    await expect(row.getByRole('cell', { name: c.approver, exact: true })).toBeVisible();
    await capture(page, 'my-work-approver');
    await page.goto(caseUrl);
    await expect(page.getByText(c.readOnlyApprover)).toBeVisible();
    await expect(page.getByRole('button', { name: c.save })).toHaveCount(0);
    await expect(page.getByRole('button', { name: c.readiness.submit })).toHaveCount(0);
    await expect(page.getByText('Durante el control en proceso se detectan etiquetas con el número de lote ilegible.')).toBeVisible();
    // Blanks are not hidden: those QA weighs before approving stay in place, the rest are counted and folded.
    await expect(section(page, c.sections.product).getByText(c.fields['product.marketActionAssessment'], { exact: true })).toBeVisible();
    await expect(section(page, c.sections.impact).getByText(fill(c.emptyFields.other, { count: 10 }))).toBeVisible();
    await section(page, c.sections.investigation).getByText(fill(c.emptyFields.other, { count: 5 })).click();
    await expect(section(page, c.sections.investigation).getByText(c.fields['investigation.rootCauseStatement'], { exact: true })).toBeVisible();
    await capture(page, 'case-approver');
    await page.getByRole('button', { name: c.actions.menu }).click();
    await expect(page.getByRole('menuitem')).toHaveText([c.actions.reassign]);
    await page.getByRole('menuitem', { name: c.actions.reassign }).click();
    await expect(page.getByRole('dialog').getByLabel(c.actions.reviewer, { exact: true })).toHaveValue(/.+/);
    await capture(page, 'case-reassign-dialog');
    // Only what changes is sent: without a change there is nothing to assign.
    await page.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Reparto de la semana');
    await page.getByRole('dialog').getByRole('button', { name: c.actions.reassign }).click();
    await expect(page.getByRole('dialog').getByText(c.actions.nothingChanged)).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: t.app.cancel }).click();
  });

  await test.step('the reviewer reopens it with a reason; a second tab saves first and the first sees the conflict', async () => {
    const { page, context } = reviewer;
    await page.goto(caseUrl);
    await page.getByRole('button', { name: c.actions.menu }).click();
    await page.getByRole('menuitem', { name: c.actions.reopen }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Falta la verificación del reetiquetado');
    await capture(page, 'case-reopen-dialog');
    await dialog.getByRole('button', { name: c.actions.reopen }).click();
    await expect(page.getByText(c.actions.reopened)).toBeVisible();
    await expect(page.getByText(fill(c.headerLine, { reference: 'DEV-0001', number: 2, state: c.states.draft }))).toBeVisible();

    // Both tabs edit revision 2; the other one saves first, with its reason (a submission passed once).
    const other = await context.newPage();
    await other.goto(caseUrl);
    await other.getByLabel(c.fields['header.title'], { exact: true }).fill(`${TITLE} (verificado)`);
    await other.getByRole('button', { name: c.save }).click();
    const reason = other.getByRole('dialog');
    await expect(reason.getByText(c.reasonText)).toBeVisible();
    await reason.getByLabel(t.app.reason, { exact: true }).fill('Título aclarado tras reabrir');
    await capture(other, 'case-reason-dialog');
    await reason.getByRole('button', { name: c.save }).click();
    await expect(other.getByText(fill(c.saved, { number: 3 }), { exact: true })).toBeVisible();
    await other.close();

    await page.getByLabel(c.fields['investigation.rootCauseStatement'], { exact: true }).fill('Cabezal de impresión desgastado.');
    await page.getByRole('button', { name: c.save }).click();
    await page.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Causa raíz añadida');
    await page.getByRole('dialog').getByRole('button', { name: c.save }).click();
    await expect(page.getByRole('alert').filter({ hasText: c.staleTitle })).toBeVisible();
    // The unsaved change stays on screen until the user reloads.
    await expect(page.getByLabel(c.fields['investigation.rootCauseStatement'], { exact: true })).toHaveValue('Cabezal de impresión desgastado.');
    await capture(page, 'case-conflict');
    await page.getByRole('alert').getByRole('button', { name: c.reload }).click();
    await expect(page.getByLabel(c.fields['header.title'], { exact: true })).toHaveValue(`${TITLE} (verificado)`);
    await expect(page.getByLabel(c.fields['investigation.rootCauseStatement'], { exact: true })).toHaveValue('');
    await expect(page.getByText(fill(c.clean, { number: 3 }), { exact: true })).toBeVisible();
  });

  await test.step('the history shows each revision with its reason and changes; the trail shows the case’s events', async () => {
    const { page } = reviewer;
    await page.getByRole('link', { name: c.tabs.history }).click();
    const revisions = page.locator('main ol > li');
    await expect(revisions).toHaveCount(3);
    const third = revisions.first();
    await expect(third.getByText(fill(c.history.revision, { number: 3 }))).toBeVisible();
    await expect(third.getByText('Título aclarado tras reabrir')).toBeVisible();
    await expect(third.getByText(c.fields['header.title'], { exact: true })).toBeVisible();
    await third.getByRole('button', { name: c.history.compare }).click();
    await expect(third.getByRole('row').filter({ hasText: `${TITLE} (verificado)` })).toBeVisible();
    // The linked report is named without opening the comparison.
    await expect(revisions.nth(1).getByText(fill(c.history.link, { role: c.documents.roles.deviation_report, name: `${REPORT} · versión 1` }))).toBeVisible();
    await capture(page, 'case-history');
    await expectFitsPhone(page);

    await page.getByRole('link', { name: c.tabs.audit }).click();
    const trail = page.locator('main ol');
    for (const action of ['cases.case.revision.saved', 'cases.case.reopened', 'cases.case.submitted', 'cases.case.submission_blocked', 'cases.case.created'] as const) {
      await expect(trail.getByText(t.app.audit.actions[action], { exact: true }).first()).toBeVisible();
    }
    await expect(trail.getByText('Falta la verificación del reetiquetado')).toBeVisible();
    await expect(trail.getByText(`${t.app.audit.objectTypes.case} · DEV-0001`).first()).toBeVisible();
    await capture(page, 'case-audit');
  });

  await test.step('a submission over a head someone else replaced is refused; «Reload» waits for that head', async () => {
    const { page, context } = reviewer;
    await page.goto(caseUrl);
    await expect(page.getByText(fill(c.clean, { number: 3 }), { exact: true })).toBeVisible();
    const other = await context.newPage();
    await other.goto(caseUrl);
    await other.getByLabel(c.fields['investigation.rootCauseStatement'], { exact: true }).fill('Cabezal de impresión desgastado.');
    await other.getByRole('button', { name: c.save }).click();
    await other.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Causa raíz añadida');
    await other.getByRole('dialog').getByRole('button', { name: c.save }).click();
    await expect(other.getByText(fill(c.saved, { number: 4 }), { exact: true })).toBeVisible();
    await other.close();

    await readiness(page).getByRole('button', { name: c.readiness.submit }).click();
    const alert = page.getByRole('alert').filter({ hasText: c.staleSubmitTitle });
    await expect(alert).toBeVisible();
    await expect(alert.getByRole('button', { name: c.reload })).toBeEnabled();
    // The form is not on the head that would be submitted: submitting waits for the reload.
    await expect(readiness(page).getByRole('button', { name: c.readiness.submit })).toBeDisabled();
    await expect(readiness(page).getByText(c.readiness.submitNewer)).toBeVisible();
    await capture(page, 'case-submit-conflict');
    await alert.getByRole('button', { name: c.reload }).click();
    await expect(readiness(page).getByRole('button', { name: c.readiness.submit })).toBeEnabled();
    await expect(page.getByLabel(c.fields['investigation.rootCauseStatement'], { exact: true })).toHaveValue('Cabezal de impresión desgastado.');
    await readiness(page).getByRole('button', { name: c.readiness.submit }).click();
    await expect(page.getByText(c.readiness.submitted)).toBeVisible();
    await expect(page.getByText(fill(c.headerLine, { reference: 'DEV-0001', number: 4, state: c.states.ready_for_evaluation }))).toBeVisible();
  });

  await test.step('the organization’s trail shows the uploads that began, without their file names for administration (AUD-D3)', async () => {
    const { page } = admin;
    await page.goto(`/app/o/${slug}/audit`);
    await page.getByLabel(t.app.audit.action, { exact: true }).selectOption('documents.version.created');
    await page.getByRole('button', { name: t.app.filter }).click();
    const rows = page.locator('main ol > li');
    await expect(rows).toHaveCount(2);
    await expect(rows.getByText(t.app.audit.actions['documents.version.created'], { exact: true })).toHaveCount(2);
    await expect(rows.filter({ hasText: REPORT })).toHaveCount(0);
    await capture(page, 'audit-uploads');
  });

  await test.step('the case speaks the interface language', async () => {
    const { page } = reviewer;
    await page.goto(caseUrl);
    // The shell adopts the account's language once the session is read; switch after that.
    await expect(page.getByRole('heading', { name: c.readiness.title })).toBeVisible();
    await page.evaluate(() => {
      localStorage.setItem('mezq.locale', 'en');
      window.dispatchEvent(new StorageEvent('storage'));
    });
    await expect(page.getByRole('heading', { name: en.app.cases.readiness.title })).toBeVisible();
    await expect(page.getByRole('link', { name: en.app.cases.tabs.history })).toBeVisible();
    await expect(page.getByText(fill(en.app.cases.clean, { number: 4 }), { exact: true })).toBeVisible();
    await page.evaluate(() => {
      localStorage.setItem('mezq.locale', 'es');
      window.dispatchEvent(new StorageEvent('storage'));
    });
    await expect(page.getByRole('heading', { name: c.readiness.title })).toBeVisible();
  });

  await test.step('a command whose case changed under its dialog does nothing, says so and leaves only the way out', async () => {
    const { page, context } = reviewer;
    await page.getByRole('button', { name: c.actions.menu }).click();
    await page.getByRole('menuitem', { name: c.actions.withdraw }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Registrado por duplicado');
    // Another tab reopens it meanwhile: the same revision, in another state.
    const other = await context.newPage();
    await other.goto(caseUrl);
    await other.getByRole('button', { name: c.actions.menu }).click();
    await other.getByRole('menuitem', { name: c.actions.reopen }).click();
    await other.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Falta precisar el área');
    await other.getByRole('dialog').getByRole('button', { name: c.actions.reopen }).click();
    await expect(other.getByText(c.actions.reopened)).toBeVisible();
    await other.close();

    await dialog.getByRole('button', { name: c.actions.withdraw }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: c.actions.changed.case_changed })).toBeVisible();
    await expect(dialog.getByRole('button', { name: c.actions.withdraw })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: t.app.close })).toBeFocused();
    await capture(page, 'case-command-changed', { window: true });
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(fill(c.headerLine, { reference: 'DEV-0001', number: 4, state: c.states.draft }))).toBeVisible();
  });

  await test.step('what was written stays, read only, when a save is refused as stale on a case that takes no more edits', async () => {
    const { page, context } = reviewer;
    const area = page.getByLabel(c.fields['event.areaOrProcess'], { exact: true });
    await area.fill('Área que se copiará');
    const other = await context.newPage();
    await other.goto(caseUrl);
    await other.getByLabel(c.fields['investigation.rootCauseStatement'], { exact: true }).fill('Cabezal de impresión desgastado y sin recambio.');
    await other.getByRole('button', { name: c.save }).click();
    await other.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Causa raíz precisada');
    await other.getByRole('dialog').getByRole('button', { name: c.save }).click();
    await expect(other.getByText(fill(c.saved, { number: 5 }), { exact: true })).toBeVisible();
    await other.close();
    // As the case reads once sent to approval (simulated over HTTP); the refusal is the server's own.
    const caseApi = `**/api${caseUrl.replace('/app/o/', '/orgs/')}`;
    await page.route(caseApi, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const real = await route.fetch();
      const detail = (await real.json()) as { permissions: object };
      await route.fulfill({ response: real, json: { ...detail, state: 'in_approval', permissions: { ...detail.permissions, edit: false, submit: false } } });
    });
    await page.getByRole('button', { name: c.save }).click();
    await page.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Área precisada');
    await page.getByRole('dialog').getByRole('button', { name: c.save }).click();
    const alert = page.getByRole('alert').filter({ hasText: c.staleTitle });
    await expect(alert.getByText(c.staleTextClosed)).toBeVisible();
    await expect(alert.getByText(c.readOnlyInApproval)).toBeVisible();
    await expect(area).toHaveValue('Área que se copiará');
    await expect(area).not.toBeEditable();
    await expect(page.getByRole('button', { name: c.save })).toHaveCount(0);
    await capture(page, 'case-conflict-closed');
    await alert.getByRole('button', { name: c.reload }).click();
    await expect(area).toHaveCount(0);
    await expect(page.getByText(c.readOnlyInApproval)).toBeVisible();
    await expect(page.getByText('Cabezal de impresión desgastado y sin recambio.')).toBeVisible();
    await page.unroute(caseApi);
    await page.goto(caseUrl);
    await expect(area).toBeVisible();
  });

  await test.step('a command that ends editing asks to discard the unsaved changes in its own dialog', async () => {
    const { page } = reviewer;
    await page.getByLabel(c.fields['event.areaOrProcess'], { exact: true }).fill('Acondicionamiento, línea 3 (revisado)');
    await page.getByRole('button', { name: c.actions.menu }).click();
    await page.getByRole('menuitem', { name: c.actions.withdraw }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(c.actions.discardWithdraw)).toBeVisible();
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Duplicado');
    await dialog.getByRole('button', { name: c.actions.withdraw }).click();
    await expect(dialog.getByText(c.actions.discardRequired)).toBeVisible();
    await capture(page, 'case-withdraw-discard');
    await dialog.getByRole('button', { name: t.app.cancel }).click();
    const area = page.getByLabel(c.fields['event.areaOrProcess'], { exact: true });
    await expect(area).toHaveValue('Acondicionamiento, línea 3 (revisado)');

    // Confirmed (simulated over HTTP, for the case to go on after this): what was written is gone, and nothing asks about it again.
    const caseApi = `**/api${caseUrl.replace('/app/o/', '/orgs/')}`;
    let withdrawn = false;
    await page.route(`${caseApi}/withdraw`, async (route) => {
      withdrawn = true;
      await route.fulfill({ json: { status: 'done' } });
    });
    await page.route(caseApi, async (route) => {
      if (!withdrawn) return route.continue();
      const real = await route.fetch();
      const detail = (await real.json()) as { permissions: object };
      await route.fulfill({ response: real, json: { ...detail, state: 'withdrawn', permissions: { ...detail.permissions, edit: false, submit: false, withdraw: false, reopen: false, reassign: false } } });
    });
    await page.getByRole('button', { name: c.actions.menu }).click();
    await page.getByRole('menuitem', { name: c.actions.withdraw }).click();
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Duplicado');
    await dialog.getByLabel(c.actions.discardLabel, { exact: true }).check();
    await dialog.getByRole('button', { name: c.actions.withdraw }).click();
    await expect(page.getByText(c.actions.withdrawn)).toBeVisible();
    await expect(page.getByText(c.readOnlyClosed)).toBeVisible();
    await expect(area).toHaveCount(0);
    await expect(page.getByText(c.closedTitle)).toHaveCount(0);
    await page.getByRole('link', { name: c.tabs.history, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${caseUrl}/history$`));
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.unroute(`${caseApi}/withdraw`);
    await page.unroute(caseApi);
    await page.goto(caseUrl);
    await area.fill('Acondicionamiento, línea 3 (revisado)');
  });

  await test.step('a failed refresh keeps the draft on screen; a refusal that withdraws access replaces it', async () => {
    const { page } = reviewer;
    const caseApi = `**/api${caseUrl.replace('/app/o/', '/orgs/')}`;
    const answer = (status: number, error: string) => page.route(caseApi, (route) => (route.request().method() === 'GET' ? route.fulfill(json(status, error)) : route.continue()));
    await answer(503, 'internal');
    await page.getByRole('button', { name: c.save }).click();
    await page.getByRole('dialog').getByLabel(t.app.reason, { exact: true }).fill('Área precisada');
    await page.getByRole('dialog').getByRole('button', { name: c.save }).click();
    const failed = page.getByRole('alert').filter({ hasText: t.app.pageError.refreshFailed });
    await expect(failed).toBeVisible();
    await expect(page.getByLabel(c.fields['event.areaOrProcess'], { exact: true })).toHaveValue('Acondicionamiento, línea 3 (revisado)');
    await capture(page, 'case-refresh-failed');
    await page.unroute(caseApi);
    await answer(404, 'not_found');
    await failed.getByRole('button', { name: t.app.retry }).click();
    await expect(page.getByRole('heading', { name: t.app.pageError.notFound.case.title })).toBeVisible();
    await expect(page.getByLabel(c.fields['event.areaOrProcess'], { exact: true })).toHaveCount(0);
    await capture(page, 'case-access-lost');
    await page.unroute(caseApi);
  });

  await test.step('an ended session goes to the login whatever is unsaved; signing out asks before revoking anything', async () => {
    const { page, context } = reviewer;
    const area = page.getByLabel(c.fields['event.areaOrProcess'], { exact: true });
    await page.goto(caseUrl);
    await area.fill('Cambio sin guardar');
    // The session ends elsewhere (another tab signs out): the forced redirect is not held back.
    await page.route('**/api/auth/session', (route) => route.fulfill(json(401, 'unauthenticated')));
    const other = await context.newPage();
    await other.goto('/es');
    await other.evaluate(() => localStorage.setItem('mezq.session', String(Date.now())));
    await expect(page).toHaveURL(/\/app\/login$/);
    await expect(page.getByText(t.app.unsaved.title)).toHaveCount(0);
    await page.unroute('**/api/auth/session');
    await other.close();

    let logouts = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/auth/logout')) logouts += 1;
    });
    await page.goto(caseUrl);
    await area.fill('Cambio sin guardar');
    await page.getByRole('button', { name: t.app.user.menu }).first().click();
    await page.getByRole('menuitem', { name: t.app.user.signOut }).click();
    const ask = page.getByRole('dialog');
    await expect(ask.getByText(t.app.unsaved.title)).toBeVisible();
    await capture(page, 'sign-out-unsaved');
    await ask.getByRole('button', { name: t.app.unsaved.stay }).click();
    await expect(area).toHaveValue('Cambio sin guardar');
    expect(logouts).toBe(0);
    await page.getByRole('button', { name: t.app.user.menu }).first().click();
    await page.getByRole('menuitem', { name: t.app.user.signOut }).click();
    await page.getByRole('dialog').getByRole('button', { name: t.app.unsaved.signOut }).click();
    await expect(page.getByText(t.auth.signIn.signedOut)).toBeVisible();
    expect(logouts).toBe(1);
  });

  for (const { page, errors } of [operator, admin, reviewer, approver]) {
    await page.close();
    expect(errors).toEqual([]);
  }
});