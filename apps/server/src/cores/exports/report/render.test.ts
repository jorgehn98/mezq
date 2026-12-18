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
import { describe, expect, it } from 'vitest';
import { buildReportModel } from '../model.ts';
import { compact, pdfStreams, pdfText } from '../pdf/testing.ts';
import { DOWNGRADED, MANUAL, MODEL_FINDING, richInput, RULE_FINDING, worstInput, worstStatement } from '../testing.ts';
import { REPORT_CATALOGS, renderReport, REPORT_TEMPLATE_VERSION } from './render.ts';

/**
 * The SHA-256 of the ES and EN PDF of `richInput()`, by template version. A new value means a new
 * REPORT_TEMPLATE_VERSION and a new entry, never an edit of an old one: the layout, the fonts, the
 * ICC profile, a catalog text and node:zlib's deflate all reach these bytes.
 */
const FILE_SHA256_BY_VERSION: Record<string, Record<Locale, string>> = {
  'report-1.0.0': { es: '92a165fc8174d429b155d16c8eed02341ef4ad2c484417d7fdfd206fa4002711', en: '52ce810b8273b327fc9a228d3b60b0ec00de16e1b01cf94d84a1fdbe6442f335' },
};

/** Every text of the model the PDF must give back: the customer's, the model's and people's words, the names, identifiers and hashes. */
function textsOf(model: ReportModelV1): string[] {
  const c = model.revision.content;
  const ev = model.evaluation;
  return [
    model.organization.name,
    model.case.reference,
    model.revision.contentSha256,
    model.review.id,
    model.review.recordSha256,
    model.auditHead.eventId,
    model.auditHead.hash,
    String(model.auditHead.seq),
    ...[c.header.title, c.header.externalReference, c.event.areaOrProcess, c.event.description, c.event.occurredOn, c.product.nameOrCode],
    ...c.event.immediateActions.flatMap((a) => [a.description, a.takenOn]),
    ...c.product.batches.map((b) => b.lot),
    ...c.capa.actions.flatMap((a) => [a.description, a.ownerFunction, a.dueOn]),
    ...Object.values(model.signatures).flatMap((s) => [s.signerName, s.meaningText, s.signedAt.slice(0, 10), s.recordSha256, s.manifestSha256]),
    ...model.submissions.flatMap((s) => [s.recordSha256, s.returned?.reason]),
    ...model.revision.documents.flatMap((d) => [d.name, d.sha256]),
    model.ruleRun.rulesetSha256,
    model.ruleRun.inputSha256,
    ...model.evaluations.flatMap((e) => [e.id, e.reason, e.errorCode]),
    ...[ev.id, ev.runId, ev.profile.hash, ev.prompt.sha256, ev.outputSchema.sha256, ev.corpusRelease.manifestSha256, ev.snapshotSha256, ev.inputSha256, ev.outputSha256],
    ...ev.calls.flatMap((call) => [call.provider, call.model]),
    ...model.proposals.flatMap((p) => [p.decision.comment]),
    ...model.findings.flatMap((f) => [
      f.statement,
      f.decision?.correctedStatement,
      f.decision?.comment,
      ...f.citations.flatMap((cit) => [cit.quote, cit.anchor.corpus?.attribution, cit.anchor.corpus?.sourceCode, cit.anchor.document?.name]),
    ]),
    ...model.findings.flatMap((f) => [f.decision?.decidedBy.name, f.author?.by.name]),
    ...model.questions,
  ].filter((s): s is string => typeof s === 'string' && s !== '');
}

const MODEL = buildReportModel(richInput());
const RENDERED = { es: renderReport(MODEL, 'es'), en: renderReport(MODEL, 'en') };
const TEXT = { es: await pdfText(RENDERED.es.bytes), en: await pdfText(RENDERED.en.bytes) };
const whole = (locale: Locale) => TEXT[locale].pages.join('\n');

describe('the report PDF', () => {
  it('gives the same bytes on every render', () => {
    for (const locale of LOCALES) expect(Buffer.from(renderReport(MODEL, locale).bytes).equals(Buffer.from(RENDERED[locale].bytes))).toBe(true);
  });

  it('has the pinned SHA-256 of its template version, in Spanish and in English', () => {
    expect(Object.keys(FILE_SHA256_BY_VERSION)).toContain(REPORT_TEMPLATE_VERSION);
    expect({ es: RENDERED.es.fileSha256, en: RENDERED.en.fileSha256 }).toEqual(FILE_SHA256_BY_VERSION[REPORT_TEMPLATE_VERSION]);
  });

  it('prints the same content hash in both languages', () => {
    expect(RENDERED.es.contentSha256).toBe(RENDERED.en.contentSha256);
    for (const locale of LOCALES) expect(compact(whole(locale))).toContain(RENDERED.es.contentSha256);
  });

  it.each(LOCALES)('gives back every text of the model (%s)', (locale) => {
    const text = compact(whole(locale));
    expect(textsOf(MODEL).filter((s) => !text.includes(compact(s)))).toEqual([]);
  });

  it.each(LOCALES)('prints the signatures, the translated meaning and the ICH attribution in the labels of its language (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const text = compact(whole(locale));
    const labels = locale === 'es' ? ['Revisado por', 'Aprobado por', 'Traducción', 'Extracto adaptado'] : ['Reviewed by', 'Approved by', 'Translation', 'Adapted extract'];
    for (const label of labels) expect(text).toContain(compact(label));
    // Each signature's meaning in the other language is printed as its translation.
    expect(text).toContain(compact(locale === 'es' ? 'Apruebo la revisión QA asistida por IA del expediente DEV-0001, revisión 3' : 'I confirm that I have reviewed every finding of the AI-assisted QA review of record DEV-0001, revision 3'));
    expect(text).toContain(compact(t.notice[2] as string));
    expect(TEXT[locale].title).toBe(`${t.title} · DEV-0001`);
    expect(TEXT[locale].language).toBe(locale === 'es' ? 'es-ES' : 'en-GB');
  });

  it.each(LOCALES)('marks what the AI produced and names the origin of every finding (%s)', (locale) => {
    const t = REPORT_CATALOGS[locale];
    const text = compact(whole(locale));
    const heading = (n: number) => compact(t.findings.finding.replace('{number}', String(n)));
    expect(text).toContain(`${heading(1)}·${compact(t.marks.rule.replace('{rule}', 'capa_effectiveness'))}`);
    expect(text).toContain(`${heading(2)}·${t.marks.ai}`);
    expect(text).toContain(`${heading(3)}·${t.marks.ai}`);
    expect(text).toContain(`${heading(4)}·${t.marks.manual}`);
    expect(text).toContain(compact(t.findings.insufficient));
    expect(text).toContain(`${t.marks.ai}·${compact(MODEL.questions[0] as string)}`);
    expect(text).toContain(`${t.marks.ai}·${compact(t.proposals.values.inadequate)}`);
    expect(MODEL.findings.map((f) => f.id)).toEqual([RULE_FINDING, MODEL_FINDING, DOWNGRADED, MANUAL]);
  });

  it.each(LOCALES)('counts the characters without a glyph and warns in the header of every page (%s)', (locale) => {
    expect(RENDERED[locale].missingGlyphs).toBe(2);
    const warning = compact(REPORT_CATALOGS[locale].missingGlyphs.replace('{count}', '2'));
    expect(TEXT[locale].pages.every((page) => compact(page).includes(warning))).toBe(true);
    expect(whole(locale)).toContain('漢字');
  });

  it.each(LOCALES)('numbers its pages «n of N» (%s)', (locale) => {
    const { pages } = TEXT[locale];
    expect(pages.length).toBe(RENDERED[locale].pages);
    pages.forEach((page, i) => expect(compact(page)).toContain(compact(REPORT_CATALOGS[locale].footer.replace('{reference}', 'DEV-0001').replace('{number}', '3').replace('{hash}', MODEL_HASH12()).replace('{page}', String(i + 1)).replace('{pages}', String(pages.length)))));
  });

  it.each(LOCALES)('is built for PDF/A-2u but never says so, nor that it is a signed PDF (%s)', (locale) => {
    const bytes = Buffer.from(RENDERED[locale].bytes);
    const raw = bytes.toString('latin1');
    const xmp = raw.slice(raw.indexOf('<?xpacket begin'), raw.indexOf('<?xpacket end'));
    expect(xmp).not.toMatch(/pdfaid/);
    expect(xmp).toContain('<mezq:aiContent>True</mezq:aiContent>');
    expect(xmp).toContain(`<mezq:contentSha256>${MODEL_CONTENT()}</mezq:contentSha256>`);
    expect(xmp).toContain(`<mezq:recordSha256>${MODEL.review.recordSha256}</mezq:recordSha256>`);
    expect(xmp).toContain(`<mezq:reportTemplateVersion>${REPORT_TEMPLATE_VERSION}</mezq:reportTemplateVersion>`);
    expect(xmp).toContain('<xmp:CreateDate>2026-12-18T14:03:07Z</xmp:CreateDate>');
    expect(raw).toContain('/OutputIntents [4 0 R]');
    expect(raw).toContain('/S /GTS_PDFA1');
    expect(raw).toContain('/DestOutputProfile 5 0 R');
    expect(raw).toContain(`/ID [<${MODEL_CONTENT().slice(0, 32)}> <${MODEL_CONTENT().slice(0, 32)}>]`);
    const icc = readFileSync(new URL('../pdf/fonts/sRGB2014.icc', import.meta.url));
    expect(pdfStreams(bytes).some((s) => s.dict.includes('/N 3') && s.data.equals(icc))).toBe(true);
    for (const forbidden of ['/Encrypt', '/JavaScript', '/JS ', '/EmbeddedFile', '/OpenAction', '/AA ', '/SMask', '/Annots', '/CA ', '/ca ']) expect(raw).not.toContain(forbidden);
    expect(whole(locale)).not.toMatch(/PDF\/A|PDF firmado|signed PDF/i);
  });

  it('stays small with the largest content a revision holds, and paginates it', async () => {
    const worst = renderReport(buildReportModel(worstInput()), 'es');
    const { pages } = await pdfText(worst.bytes);
    expect(pages.length).toBe(worst.pages);
    expect(pages.length).toBeGreaterThan(50);
    expect(compact(pages.at(-1) as string)).toContain(compact(`página ${pages.length} de ${pages.length}`));
    expect(compact(pages.join(''))).toContain(compact(worstStatement(19)));
    // Stage E5 estimates under 2 MB for the worst case; the bucket takes 25 MiB.
    expect(worst.bytes.length).toBeLessThan(2 * 1024 * 1024);
    expect(RENDERED.es.bytes.length).toBeLessThan(400 * 1024);
  });
});

const MODEL_CONTENT = () => RENDERED.es.contentSha256;
const MODEL_HASH12 = () => RENDERED.es.contentSha256.slice(0, 12);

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
