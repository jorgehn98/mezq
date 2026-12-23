import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LOCALES, type Locale } from '@mezq/contracts';
import {
  ANSWERS,
  BATCH_STATUSES,
  CAPA_ACTION_STATUSES,
  CAPA_ACTION_TYPES,
  CASE_DOCUMENT_ROLES,
  CLASSIFICATIONS,
  DETECTION_METHODS,
  EVIDENCE_KINDS,
  IMPACT_AREAS,
  INVESTIGATION_METHODS,
  ROOT_CAUSE_CATEGORIES,
  RULE_IDS,
  RULE_META,
  RULE_OUTCOMES,
} from '@mezq/contracts/cases';
import { REGULATORY_STATES } from '@mezq/contracts/corpus';
import { VERSION_STATES } from '@mezq/contracts/documents';
import { EVALUATION_STATES, FINDING_KINDS, FINDING_SECTIONS, FINDING_SEVERITIES } from '@mezq/contracts/evaluations';
import type { ReportModelV1 } from '@mezq/contracts/exports';
import { ROLES } from '@mezq/contracts/orgs';
import { DECISIONS, PROPOSAL_SECTIONS, PROPOSAL_VALUES, SIGNATURE_METHODS } from '@mezq/contracts/reviews';
import { signatureDeclaration } from '@mezq/contracts/signatures';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../../kernel/hash.ts';
import { buildReportModel } from '../model.ts';
import { flat, pdfStreams, pdfText } from '../pdf/testing.ts';
import { MAX_DISTINCT_MISSING } from '../pdf/text.ts';
import { DOWNGRADED, EVIDENCE_VERSION, fixture, MANUAL, minimalInput, MODEL_FINDING, richInput, RULE_FINDING, worstInput, worstStatement } from '../testing.ts';
import { fill, REPORT_CATALOGS, renderReport, REPORT_TEMPLATE_VERSION } from './render.ts';

/**
 * What `report-1.0.0` is made of, pinned: the SHA-256 of the ES and EN PDF of `richInput()`, of the
 * whole catalog (RFC 8785) and of each asset as published. A new value means a new
 * REPORT_TEMPLATE_VERSION and a new entry, never an edit of an old one (`report-1.0.0` was pinned
 * again for the last time before its first use in production, EXP-D4): the layout, the fonts, the
 * ICC profile, the wordmark and a catalog text all reach the PDF's bytes; the runtime does not (the
 * streams are stored, not deflated by the zlib Node links), so these hashes hold in CI, in the image
 * and on any machine.
 */
const PINNED_BY_VERSION: Record<string, { files: Record<Locale, string>; catalog: string; assets: Record<string, string> }> = {
  'report-1.0.0': {
    files: { es: '58a02ce56052dff5a1bcf689bbd7a880231256f5fbc6817f7cabfe6b19ade14c', en: '961b590b22629a00b42c4cdfd717885b660ceaa9e62aeb920fa60ab71396e7f0' },
    catalog: 'af0338b51b8ee1ef2e06d0b688e74367c97dcce32a43f390a28ed56d6769c2d2',
    assets: {
      'IBMPlexSans-Regular.ttf': '975dcda37d80f038dcd143c22e33ca2d97a0cc5a929aace1c749153b0fe1afa5',
      'IBMPlexSans-SemiBold.ttf': 'a20caf8286023a6a7a85e40b1d2a4ae9fc3e3b1f9eda8f4c542dd4986af67bb1',
      'IBMPlexMono-Regular.ttf': '7c6fbddca4b700be918f5f6183d9bd4464fa427fe435f0b480d77fe2bb8c5a43',
      'sRGB2014.icc': '384b832de3412066743b52a75ee906b6fb9fb8d9e09e936fc2c43223815c6e0a',
    },
  },
};
const PINNED = PINNED_BY_VERSION[REPORT_TEMPLATE_VERSION];
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const instant = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

const submissionTexts = (submissions: ReportModelV1['submissions']) =>
  submissions.flatMap((s) => [s.signedBy.name, s.signedBy.email, instant(s.signedAt), s.recordSha256, s.returned?.by.name, s.returned && instant(s.returned.at), s.returned?.reason]);

/**
 * The model's texts in the order the report prints them: the customer's, the model's and people's
 * words, names, instants, identifiers and hashes. Labels and catalog texts are the other tests'.
 */
function sequenceOf(model: ReportModelV1): string[] {
  const c = model.revision.content;
  const ev = model.evaluation;
  const { review, approval } = model.signatures;
  return [
    model.organization.name,
    model.case.reference,
    model.organization.name,
    model.case.reference,
    c.header.externalReference,
    c.header.title,
    model.revision.contentSha256,
    model.review.id,
    model.review.recordSha256,
    model.auditHead.hash,
    model.auditHead.eventId,
    ...[review, approval].flatMap((s) => [s.signerName, s.signerEmail, instant(s.signedAt), s.meaningText, s.recordSha256, s.manifestSha256, s.previousSignatureSha256]),
    ...submissionTexts(model.submissions),
    ...model.earlierReviews.flatMap((r) => [r.id, r.evaluationId, ...submissionTexts(r.submissions)]),
    // Every text and date field of the content, in the order the snapshot prints it.
    ...[c.header.title, c.header.externalReference, c.event.occurredOn, c.event.detectedOn, c.event.recordedOn, c.event.areaOrProcess, c.event.description],
    ...c.event.immediateActions.flatMap((a) => [a.description, a.takenOn]),
    c.event.immediateActionsNotApplicable,
    c.product.nameOrCode,
    ...c.product.batches.map((b) => b.lot),
    c.product.marketActionAssessment,
    c.classification.justification,
    ...IMPACT_AREAS.map((area) => c.impact[area].notes),
    ...[c.investigation.rootCauseStatement, c.investigation.systemicCausesExcluded, c.investigation.closedOn],
    ...c.capa.actions.flatMap((a) => [a.description, a.ownerFunction, a.dueOn, a.completedOn]),
    ...[c.capa.effectiveness.criterion, c.capa.effectiveness.method, c.capa.effectiveness.plannedOn, c.capa.effectiveness.notNeededJustification, c.capa.notApplicable],
    ...model.revision.documents.flatMap((d) => [d.name, d.sha256]),
    model.ruleRun.rulesetSha256,
    model.ruleRun.inputSha256,
    ...model.evaluations.flatMap((e) => [e.id, e.requestedBy.name, instant(e.requestedAt), e.reason, ...e.runs.flatMap((r) => [...(r.number > 1 ? [r.requestedBy.name, instant(r.requestedAt), r.reason] : []), r.errorCode])]),
    ev.id,
    ev.runId,
    ev.profile.hash,
    ...ev.calls.flatMap((call) => [call.provider, call.model]),
    ...[ev.prompt.sha256, ev.outputSchema.sha256, ev.retrievalVersion, ev.corpusRelease.manifestSha256, ev.ruleset.sha256, ev.snapshotSha256, ev.inputSha256, ev.outputSha256],
    ...model.proposals.flatMap((p) => [p.decision.comment, p.decision.decidedBy.name, instant(p.decision.decidedAt)]),
    ...model.findings.flatMap((f) => [
      f.statement,
      ...f.citations.flatMap((cit) => [cit.quote, cit.anchor.corpus?.attribution]),
      f.decision?.correctedStatement,
      f.decision?.comment,
      f.decision?.decidedBy.name,
      f.author?.by.name,
    ]),
    ...model.questions,
  ].filter((s): s is string => typeof s === 'string' && s !== '');
}

/** The texts of `sequence` that `text` does not hold in that order, each after the one before: white space aside, every character counts. */
function outOfOrder(text: string, sequence: string[]): string[] {
  const body = flat(text);
  const missing: string[] = [];
  let at = 0;
  for (const s of sequence) {
    const found = body.indexOf(flat(s), at);
    if (found < 0) missing.push(s);
    else at = found + flat(s).length;
  }
  return missing;
}

const MODEL = buildReportModel(richInput());
const RENDERED = { es: renderReport(MODEL, 'es'), en: renderReport(MODEL, 'en') };
const TEXT = { es: await pdfText(RENDERED.es.bytes), en: await pdfText(RENDERED.en.bytes) };
/** The body's text of every page, without the running header and footer: what a reader reads in order. */
const body = (locale: Locale) => TEXT[locale].bodies.join('\n');
const occurrences = (text: string, part: string) => flat(text).split(flat(part)).length - 1;

describe('the report PDF', () => {
  it('gives the same bytes on every render', () => {
    for (const locale of LOCALES) expect(Buffer.from(renderReport(MODEL, locale).bytes).equals(Buffer.from(RENDERED[locale].bytes))).toBe(true);
  });

  it('has the pinned SHA-256 of its template version: its PDFs, its catalog and its assets', () => {
    expect(PINNED).toBeDefined();
    expect({ es: RENDERED.es.fileSha256, en: RENDERED.en.fileSha256 }).toEqual(PINNED?.files);
    expect(sha256(canonicalJson(REPORT_CATALOGS))).toBe(PINNED?.catalog);
    expect(Object.fromEntries(Object.keys(PINNED?.assets ?? {}).map((name) => [name, sha256(readFileSync(new URL(`../pdf/fonts/${name}`, import.meta.url)))]))).toEqual(PINNED?.assets);
  });

  it('says which corpus release a cited source’s state is frozen in: the evaluation’s, not today’s (CRP-D4)', () => {
    expect(occurrences(body('es'), 'estado en la release 2 del corpus: Vigente')).toBeGreaterThan(0);
    expect(occurrences(body('en'), 'state in corpus release 2: Current')).toBeGreaterThan(0);
  });

  it.each(['es', 'en'] as const)('prints a discarded claim without evidence as the review tab says it, and no internal event code (%s)', (locale) => {
    const text = flat(body(locale));
    expect(text).toContain(locale === 'es' ? 'Decisión de QA Descartada' : 'QA decision Discarded');
    expect(text).toContain(locale === 'es' ? 'Último evento de auditoría n.º 42' : 'Last audit event no. 42');
    expect(text).not.toMatch(/\bseq\b/);
    expect(text).not.toContain('exports.report.generated');
  });

  it('prints the same content hash in both languages', () => {
    expect(RENDERED.es.contentSha256).toBe(RENDERED.en.contentSha256);
    for (const locale of LOCALES) expect(body(locale)).toContain(RENDERED.es.contentSha256);
  });

  it.each(LOCALES)('gives back every text of the model, in order (%s)', (locale) => {
    expect(outOfOrder(body(locale), sequenceOf(MODEL))).toEqual([]);
  });

  it.each(LOCALES)('names each signer with their account, and lists the submissions of an earlier evaluation with their return (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const text = flat(body(locale));
    for (const s of ['María José Núñez · mj.nunez@example.test', 'Jürgen O’Brien · j.obrien@example.test']) expect(text).toContain(`${t.signatures.name} ${s}`);
    const earlier = text.slice(text.indexOf(t.signatures.earlier), text.indexOf(t.sections.snapshot, text.indexOf(t.signatures.earlier)));
    expect(earlier).toContain(`${fill(t.signatures.submission, { number: 1 })} María José Núñez · mj.nunez@example.test ${t.roles.qa_reviewer} · 2026-12-18 08:45:00 UTC`);
    expect(earlier).toContain(`${t.signatures.returnedBy} Jürgen O’Brien · ${t.roles.qa_approver} · 2026-12-18 08:50:00 UTC`);
    expect(earlier).toContain(`${t.signatures.returnReason} La causa raíz no se sostiene con la evidencia.`);
  });

  it('says that an account was not recorded in a signature of before', async () => {
    const input = fixture();
    const model = buildReportModel({ ...richInput(), signatures: { review: { ...input.signatures.review, signerEmail: null }, approval: input.signatures.approval } });
    expect(flat((await pdfText(renderReport(model, 'es').bytes)).bodies.join('\n'))).toContain('Person 1 · correo no registrado');
  });

  it.each(LOCALES)('says who ran an evaluation again and why (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale].evaluations;
    expect(flat(body(locale))).toContain(`${fill(t.runNumber, { number: 2 })} ${t.states.failed} ${t.rerunBy} Lucía Ferrer · 2026-12-18 09:10:00 UTC ${t.rerunReason} reason-of-rerun ${t.errorCode} unavailable`);
  });

  it('never says a document entered whole when pages of it had no readable text, nor denies it under «Contexto truncado»', async () => {
    const text = async (gaps: number[] | null, change: Partial<ReturnType<typeof richInput>['evaluation']['evaluation']> = {}) => {
      const input = richInput();
      const snapshot = input.manifest.snapshot as NonNullable<typeof input.manifest.snapshot>;
      const model = buildReportModel({
        ...input,
        manifest: { ...input.manifest, snapshot: { ...snapshot, linkedDocuments: snapshot.linkedDocuments.map((d, i) => ({ ...d, pagesWithoutText: i === 1 ? gaps : [] })) } },
        evaluation: { ...input.evaluation, evaluation: { ...input.evaluation.evaluation, contextTruncated: false, partialDocumentVersionIds: [], ...change } },
      });
      return flat((await pdfText(renderReport(model, 'es').bytes)).bodies.join('\n'));
    };
    const evidence = EVIDENCE_VERSION;
    const none = await text([]);
    expect(none.match(/En la evaluación Entero/g)).toHaveLength(2);
    expect(none).toContain('Contexto truncado No Propuestas de sección');
    const gaps = await text([4, 5, 6, 9]);
    expect(gaps).toContain('En la evaluación En parte: sin texto legible en las páginas 4–6, 9, que el modelo no recibió');
    expect(gaps).toContain('Contexto truncado No por tamaño, pero el modelo no recibió las páginas sin texto legible');
    expect(await text([12])).toContain('sin texto legible en la página 12,');
    const unknown = await text(null);
    expect(unknown).toContain('En la evaluación Entró todo el texto extraído; no consta si había páginas sin texto legible');
    expect(unknown.match(/En la evaluación Entero/g)).toHaveLength(1);
    expect(unknown).toContain('Contexto truncado No por tamaño; no consta');
    // Truncated and with gaps: both are said. Left out, the note does not claim the model saw its passages.
    expect(await text([4], { contextTruncated: true, partialDocumentVersionIds: [evidence] })).toContain('solo los pasajes que encontró la búsqueda. Además, sin texto legible en la página 4');
    const omitted = await text([], { contextTruncated: true, omittedDocumentVersionIds: [evidence] });
    expect(omitted).toContain('En la evaluación Omitido: no cabía');
    expect(omitted).toContain('Contexto truncado Sí Algún documento vinculado no cabía entero: el modelo solo recibió los pasajes suyos que entraron en el contexto, o ninguno si figura como omitido.');
  });

  it.each(LOCALES)('says insufficient evidence for each section the evaluation abstained in, also with nothing proposed or found (%s)', async (locale) => {
    const t = REPORT_CATALOGS[locale];
    const { bodies } = await pdfText(renderReport(buildReportModel(minimalInput()), locale).bytes);
    const text = flat(bodies.join('\n'));
    expect(flat(bodies[0] as string)).toContain(`${t.decided.recommendation} ${t.findings.insufficient}`);
    expect(text).toContain(t.proposals.none);
    for (const section of ['classification', 'impact', 'root_cause', 'capa', 'effectiveness', 'recommendation'] as const) expect(text).toContain(`${t.findings.sections[section]} ${t.findings.insufficient}`);
  });

  it.each(LOCALES)('claims a decision on what has one: not on the manual findings, which name their author, nor on the model’s questions (%s)', (locale) => {
    const notice = flat(TEXT[locale].bodies[0] as string);
    // The fixture has a manual finding, which carries no decision.
    expect(buildReportModel(richInput()).findings.filter((f) => f.origin === 'manual').map((f) => [f.decision, f.author !== null])).toEqual([[null, true]]);
    expect(notice).toContain(locale === 'es' ? 'cada hallazgo de la IA y de las reglas y sobre cada propuesta de sección con un valor, y su decisión figura al lado. Los hallazgos manuales los escribieron personas de QA: llevan su autor y no una decisión.' : 'each finding of the AI and of the rules and on each section proposal with a value, and their decision is shown beside it. Manual findings were written by QA staff: they show their author, not a decision.');
    expect(notice).toContain(locale === 'es' ? 'Las preguntas del modelo solo orientan la revisión: no se deciden.' : 'The model’s questions only guide the review: they are not decided.');
  });

  it('gives back a text that runs across pages, in order', async () => {
    const model = buildReportModel(worstInput());
    const { bodies } = await pdfText(renderReport(model, 'es').bytes);
    expect(outOfOrder(bodies.join('\n'), sequenceOf(model))).toEqual([]);
    // No page holds the description whole: it runs across pages, and still reads whole and in order.
    expect(bodies.some((b) => flat(b).includes(flat(model.revision.content.event.description ?? '')))).toBe(false);
  });

  it.each(LOCALES)('reads header, body and footer in that order, the header and footer as pagination artifacts (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const { pages } = TEXT[locale];
    expect(pages.length).toBe(RENDERED[locale].pages);
    pages.forEach((page, i) => {
      expect(flat(page).startsWith(`Mezq · ${t.title} · DEV-0001`)).toBe(true);
      expect(flat(page).endsWith(fill(t.footer, { reference: 'DEV-0001', number: 3, hash: RENDERED.es.contentSha256.slice(0, 12), page: i + 1, pages: pages.length }))).toBe(true);
      expect(flat(TEXT[locale].bodies[i] as string)).not.toContain('Mezq ·');
    });
  });

  it.each(LOCALES)('draws the wordmark once, as a Form XObject the header of every page shows, its z in brass (%s)', (locale) => {
    const streams = pdfStreams(RENDERED[locale].bytes);
    const forms = streams.filter((s) => s.dict.includes('/Subtype /Form'));
    expect(forms).toHaveLength(1);
    expect(forms[0]?.data.toString('latin1')).toContain('0.706 0.525 0.294 rg');
    expect(forms[0]?.data.toString('latin1')).toContain('0.078 0.125 0.118 rg');
    const contents = streams.map((s) => s.data.toString('latin1')).filter((c) => c.includes('/Artifact'));
    expect(contents).toHaveLength(RENDERED[locale].pages);
    for (const content of contents) {
      expect(content.slice(0, content.indexOf('EMC'))).toMatch(/ cm \/Wm Do\n/);
      expect(content).not.toContain('0.706 0.525 0.294 rg');
    }
  });

  it.each(LOCALES)('names itself in its title, its header and its metadata, and shows the title in viewers (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    expect(TEXT[locale].title).toBe(`Mezq · ${t.title} · DEV-0001`);
    expect(TEXT[locale].language).toBe(locale === 'es' ? 'es-ES' : 'en-GB');
    const raw = Buffer.from(RENDERED[locale].bytes).toString('latin1');
    expect(raw).toContain('/ViewerPreferences << /DisplayDocTitle true >>');
    expect(Buffer.from(RENDERED[locale].bytes).toString('utf8')).toContain(`<rdf:li xml:lang="x-default">Mezq · ${t.title} · DEV-0001</rdf:li>`);
  });

  it.each(LOCALES)('sums up what was decided on its first page (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const first = flat(TEXT[locale].bodies[0] as string);
    expect(first).toContain(`${t.decided.findings} ${fill(t.decided.findingsValue, { total: 4, model: 2, rule: 1, manual: 1 })}`);
    expect(first).toContain(`${t.decided.decisions} ${fill(t.decided.decisionsValue, { accepted: 1, rejected: 1, corrected: 1 })}`);
    const recommendation = fill(t.decided.recommendationCorrected, { value: t.proposals.values.needs_more_information, corrected: t.proposals.values.complete_for_qa_decision });
    expect(first).toContain(`${t.decided.recommendation} ${t.marks.ai} · ${recommendation}`);
  });

  it.each(LOCALES)('prints each signature with its meaning, its declaration and their translations in the labels of its language (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const text = flat(body(locale));
    for (const label of locale === 'es' ? ['Revisado por', 'Aprobado por'] : ['Reviewed by', 'Approved by']) expect(text).toContain(label);
    const other = locale === 'es' ? 'en' : 'es';
    expect(text).toContain(flat(`${t.signatures.declaration} ${fill(t.quoted, { text: signatureDeclaration(1, locale) })}`));
    expect(text).toContain(flat(`${t.signatures.declaration} ${fill(t.quoted, { text: signatureDeclaration(1, other) })}`));
    expect(text).toContain(flat(`${t.signatures.translatedMeaning} ${fill(t.quoted, { text: locale === 'es' ? 'Apruebo la revisión QA asistida por IA del expediente DEV-0001, revisión 3' : 'I confirm that I have reviewed every finding of the AI-assisted QA review of record DEV-0001, revision 3' })}`.slice(0, -1)));
    expect(text).toContain(flat(t.disclaimer[2] as string));
    expect(text).not.toMatch(/qa_review_(reviewed|approved)/);
  });

  it.each(LOCALES)('marks what the AI produced and names the origin of every finding (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const text = flat(body(locale));
    const heading = (n: number, mark: string) => `${fill(t.findings.finding, { number: n })} · ${mark}`;
    expect(text).toContain(heading(1, fill(t.marks.rule, { rule: 'capa_effectiveness' })));
    expect(text).toContain(heading(2, t.marks.ai));
    expect(text).toContain(heading(3, t.marks.ai));
    expect(text).toContain(heading(4, t.marks.manual));
    // The fixed AI notes: «what is marked AI» over proposals and findings, plain «AI-generated» over the model's questions.
    expect(occurrences(text, t.aiMarked)).toBe(2);
    expect(occurrences(text, t.aiContent)).toBe(1);
    // The downgraded claim, and the two sections it abstained in.
    expect(text).toContain(`${t.findings.insufficient} ${t.findings.insufficientNote}`);
    expect(occurrences(text, t.findings.insufficient)).toBe(3);
    expect(text).toContain(`${t.findings.statementOriginal} ${MODEL.findings[1]?.statement}`);
    expect(text).toContain(`${t.marks.ai} · ${MODEL.questions[0]}`);
    expect(text).toContain(`${t.marks.ai} · ${t.proposals.values.inadequate}`);
    expect(text).toContain(`${fill(t.evaluations.call, { attempt: 1 })} ${fill(t.evaluations.callValue, { status: t.evaluations.callStatuses.failed, provider: t.none, model: t.none })}`);
    expect(text).toContain(t.findings.adaptedExtract);
    expect(MODEL.findings.map((f) => f.id)).toEqual([RULE_FINDING, MODEL_FINDING, DOWNGRADED, MANUAL]);
  });

  it.each(LOCALES)('counts the characters without a glyph and says on every page that copied text keeps the original (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    expect(RENDERED[locale].missingGlyphs).toBe(2);
    const notice = flat(`${t.notice.label} ${fill(t.notice.missing.other, { count: 2 })} ${t.notice.copied}`);
    expect(TEXT[locale].pages.every((page) => flat(page).includes(notice))).toBe(true);
    expect(body(locale)).toContain('漢字');
  });

  /** The rich model with one statement of the model replaced, and no other character without a glyph. */
  const withStatement = (statement: string) => {
    const input = richInput();
    return buildReportModel({
      ...input,
      submissions: input.submissions.map((s) => (s.returned ? { ...s, returned: { ...s.returned, reason: 'Falta la etiqueta del lote.' } } : s)),
      evaluation: { ...input.evaluation, findings: input.evaluation.findings.map((f) => (f.id === MODEL_FINDING ? { ...f, statement } : f)) },
    });
  };

  it('has no notice when there is nothing to warn about', async () => {
    const { pages } = await pdfText(renderReport(withStatement('Sin caracteres raros.'), 'es').bytes);
    expect(pages.filter((page) => page.includes(REPORT_CATALOGS.es.notice.label))).toEqual([]);
  });

  it('names only the exceptions the report has: format characters, right-to-left order and characters copied as U+FFFD', async () => {
    // 4 096 distinct characters without a glyph get their own CID; the four Hebrew letters after them are substituted.
    const cjk = Array.from({ length: MAX_DISTINCT_MISSING }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const t = REPORT_CATALOGS.es;
    const { pages } = await pdfText(renderReport(withStatement(`${cjk} A\u200DB שלום`), 'es').bytes);
    const exceptions = `${fill(t.notice.formats.one, { count: 1 })}, ${t.notice.rightToLeft}${t.notice.and}${fill(t.notice.substituted.other, { count: 4 })}`;
    const notice = flat(`${t.notice.label} ${fill(t.notice.missing.other, { count: MAX_DISTINCT_MISSING + 4 })} ${fill(t.notice.copiedExcept, { exceptions })}`);
    expect(pages.every((page) => flat(page).includes(notice))).toBe(true);
  });

  it('fails rather than print a rule text without a parameter it names', () => {
    const input = richInput();
    const broken = { ...input, ruleRun: { ...input.ruleRun, results: input.ruleRun.results.map((r) => (r.ruleId === 'latest_versions' ? { ...r, params: {} } : r)) } };
    expect(() => renderReport(buildReportModel(broken), 'es')).toThrow('report: no value for {role}');
  });

  it.each(LOCALES)('is built for PDF/A-2u but never says so, nor that it is a signed PDF (%s)', (locale) => {
    const bytes = Buffer.from(RENDERED[locale].bytes);
    const raw = bytes.toString('latin1');
    const content = RENDERED.es.contentSha256;
    const xmp = raw.slice(raw.indexOf('<?xpacket begin'), raw.indexOf('<?xpacket end'));
    expect(xmp).not.toMatch(/pdfaid/);
    expect(xmp).toContain('<mezq:aiContent>True</mezq:aiContent>');
    expect(xmp).toContain(`<mezq:contentSha256>${content}</mezq:contentSha256>`);
    expect(xmp).toContain(`<mezq:recordSha256>${MODEL.review.recordSha256}</mezq:recordSha256>`);
    expect(xmp).toContain(`<mezq:reportTemplateVersion>${REPORT_TEMPLATE_VERSION}</mezq:reportTemplateVersion>`);
    expect(xmp).toContain('<xmp:CreateDate>2026-12-18T14:03:07Z</xmp:CreateDate>');
    expect(raw).toContain('/OutputIntents [4 0 R]');
    expect(raw).toContain('/S /GTS_PDFA1');
    expect(raw).toContain('/DestOutputProfile 5 0 R');
    expect(raw).toContain(`/ID [<${content.slice(0, 32)}> <${content.slice(0, 32)}>]`);
    const icc = readFileSync(new URL('../pdf/fonts/sRGB2014.icc', import.meta.url));
    expect(pdfStreams(bytes).some((s) => s.dict.includes('/N 3') && s.data.equals(icc))).toBe(true);
    for (const forbidden of ['/Encrypt', '/JavaScript', '/JS ', '/EmbeddedFile', '/OpenAction', '/AA ', '/SMask', '/Annots', '/CA ', '/ca ']) expect(raw).not.toContain(forbidden);
    expect(TEXT[locale].pages.join('\n')).not.toMatch(/PDF\/A|PDF firmado|signed PDF/i);
  });

  it('stays small with the largest content a revision holds, and paginates it', async () => {
    const worst = renderReport(buildReportModel(worstInput()), 'es');
    const { pages, bodies } = await pdfText(worst.bytes);
    expect(pages.length).toBe(worst.pages);
    expect(pages.length).toBeGreaterThan(50);
    expect(flat(pages.at(-1) as string).endsWith(`página ${pages.length} de ${pages.length}`)).toBe(true);
    expect(flat(bodies.join('\n'))).toContain(flat(worstStatement(19)));
    // Stage E5 estimates under 2 MB for the worst case; the bucket takes 25 MiB.
    expect(worst.bytes.length).toBeLessThan(2 * 1024 * 1024);
    expect(RENDERED.es.bytes.length).toBeLessThan(400 * 1024);
  });
});

describe('the report catalog', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  const entries = (value: unknown, path = ''): [string, string][] =>
    typeof value === 'string' ? [[path, value]] : Object.entries(value as object).flatMap(([k, v]) => entries(v, `${path}.${k}`));

  it('has in English exactly the keys and placeholders of the Spanish one', () => {
    const [es, en] = [new Map(entries(REPORT_CATALOGS.es)), new Map(entries(REPORT_CATALOGS.en))];
    expect([...en.keys()]).toEqual([...es.keys()]);
    for (const [key, text] of es) expect([key, placeholders(en.get(key) as string)]).toEqual([key, placeholders(text)]);
    expect([...es.values(), ...en.values()].filter((text) => text.trim() === '')).toEqual([]);
  });

  it.each(LOCALES)('says every rule message and every value of the enums the report prints (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const missing = (labels: Record<string, string>, values: readonly string[]) => values.filter((v) => !labels[v]);
    expect(Object.keys(RULE_META).flatMap((id) => RULE_OUTCOMES.filter((o) => !t.rules[id as (typeof RULE_IDS)[number]][o]).map((o) => `cases.rules.${id}.${o}`))).toEqual([]);
    expect([
      ...missing(t.roles, ROLES),
      ...missing(t.languages, LOCALES),
      ...missing(t.content.options.languages, LOCALES),
      ...missing(t.content.options.detectionMethods, DETECTION_METHODS),
      ...missing(t.content.options.batchStatuses, BATCH_STATUSES),
      ...missing(t.content.options.answers, ANSWERS),
      ...missing(t.content.options.classifications, CLASSIFICATIONS),
      ...missing(t.content.options.investigationMethods, INVESTIGATION_METHODS),
      ...missing(t.content.options.rootCauseCategories, ROOT_CAUSE_CATEGORIES),
      ...missing(t.content.options.capaActionTypes, CAPA_ACTION_TYPES),
      ...missing(t.content.options.capaActionStatuses, CAPA_ACTION_STATUSES),
      ...missing(t.documents.roles, CASE_DOCUMENT_ROLES),
      ...missing(t.documents.evidenceKinds, EVIDENCE_KINDS),
      ...missing(t.documents.states, VERSION_STATES),
      ...missing(t.documents.contexts, ['whole', 'partial', 'omitted']),
      ...missing(t.evaluations.states, EVALUATION_STATES),
      ...missing(t.findings.sections, FINDING_SECTIONS),
      ...missing(t.findings.kinds, FINDING_KINDS),
      ...missing(t.findings.severities, FINDING_SEVERITIES),
      ...missing(t.findings.regulatoryStates, REGULATORY_STATES),
      ...missing(t.decisions.values, DECISIONS),
      ...missing(t.proposals.sections, PROPOSAL_SECTIONS),
      ...missing(t.proposals.values, Object.values(PROPOSAL_VALUES).flat()),
      ...missing(t.signatures.methods, SIGNATURE_METHODS),
    ]).toEqual([]);
  });
});
