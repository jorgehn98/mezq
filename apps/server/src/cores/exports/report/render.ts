import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Locale } from '@mezq/contracts';
import { IMPACT_AREAS, type RuleMessageKey } from '@mezq/contracts/cases';
import type { ReportAnchor, ReportCitation, ReportDocument, ReportFinding, ReportModelV1, ReportPerson, ReportSubmission } from '@mezq/contracts/exports';
import type { Role } from '@mezq/contracts/orgs';
import type { SignatureView } from '@mezq/contracts/reviews';
import { signatureDeclaration, signatureMeaning, signatureMeaningText } from '@mezq/contracts/signatures';
import { reportContentSha256 } from '../model.ts';
import { breakLines, drawLine, layOut, type Block, type Frame, type Line, type Page, type Rgb, type Run, type Style } from '../pdf/layout.ts';
import { FontUse } from '../pdf/text.ts';
import { readTrueType, type TrueTypeFont } from '../pdf/truetype.ts';
import { placeWordmark, WORDMARK_BOX, WORDMARK_FORM } from '../pdf/wordmark.ts';
import { A4, writePdf } from '../pdf/writer.ts';
import { en } from './i18n/en.ts';
import { es, type ReportCatalog } from './i18n/es.ts';

// The report's layout (EXP-D1, stage E5 «Contenido», SC-15): the model (mezq.report.v1) in the
// labels of one language, drawn by the PDF writer. Labels come from the report's catalog; the
// customer's, the model's and people's text goes as it is, in its own language; identifiers,
// versions and hashes go in IBM Plex Mono. Dates are printed in ISO 8601 and instants as
// «2026-12-18 14:03:07 UTC» in both languages, never through the runtime's locale data, so the bytes
// depend only on the model, the language, this template, the fonts and the ICC profile: not on the
// runtime, its locale data or the zlib Node links (the streams are written by hand, flate.ts).
// Changing any of them is a new REPORT_TEMPLATE_VERSION, with its pinned hashes in render.test.ts.

export const REPORT_TEMPLATE_VERSION = 'report-1.0.0';

export const REPORT_CATALOGS: Record<Locale, ReportCatalog> = { es, en };
const PDF_LANGUAGE: Record<Locale, string> = { es: 'es-ES', en: 'en-GB' };

export type RenderedReport = {
  bytes: Uint8Array;
  fileSha256: string;
  contentSha256: string;
  /** Characters IBM Plex has no glyph for, drawn with its U+FFFD replacement glyph. */
  missingGlyphs: number;
  pages: number;
};

type Assets = { sans: TrueTypeFont; sansBold: TrueTypeFont; mono: TrueTypeFont; icc: Uint8Array };
let assets: Assets | undefined;
const loadAssets = (): Assets => {
  const read = (name: string) => readFileSync(new URL(`../pdf/fonts/${name}`, import.meta.url));
  assets ??= {
    sans: readTrueType(read('IBMPlexSans-Regular.ttf')),
    sansBold: readTrueType(read('IBMPlexSans-SemiBold.ttf')),
    mono: readTrueType(read('IBMPlexMono-Regular.ttf')),
    icc: read('sRGB2014.icc'),
  };
  return assets;
};

const INK: Rgb = [0.086, 0.125, 0.118];
const MUTED: Rgb = [0.325, 0.369, 0.353];
const RULE: Rgb = [0.863, 0.847, 0.808];
const MARGIN = 56.69;
const BRAND = 'Mezq';
/** The running header: the wordmark, large on the first page and small on the rest, the title line, and the notice when there is one. */
const HEADER = { top: 30, firstLogo: 24, logo: 10, noticeLeading: 10.5 };

/** `{name}` placeholders filled in one pass over the template: a value is never read as a template. */
export function fill(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`report: no value for {${key}}`);
    return String(value);
  });
}

type ListPath = 'event.immediateActions' | 'product.batches' | 'capa.actions';
type OptionSet = keyof ReportCatalog['content']['options'];
type FieldKind = 'text' | 'date' | OptionSet;
type FieldPath = keyof ReportCatalog['content']['fields'];
type ContentRow = [FieldPath, FieldKind] | { list: ListPath; fields: [string, FieldKind][] };

/** The content field by field, in the editor's order (the web's SECTIONS): every field of caseContentV1 once. */
const CONTENT: { section: keyof ReportCatalog['content']['sections']; rows: ContentRow[] }[] = [
  { section: 'header', rows: [['header.title', 'text'], ['header.externalReference', 'text'], ['header.language', 'languages']] },
  {
    section: 'event',
    rows: [
      ['event.occurredOn', 'date'],
      ['event.detectedOn', 'date'],
      ['event.recordedOn', 'date'],
      ['event.detectionMethod', 'detectionMethods'],
      ['event.areaOrProcess', 'text'],
      ['event.description', 'text'],
      { list: 'event.immediateActions', fields: [['description', 'text'], ['takenOn', 'date']] },
      ['event.immediateActionsNotApplicable', 'text'],
    ],
  },
  {
    section: 'product',
    rows: [['product.nameOrCode', 'text'], ['product.affected', 'answers'], { list: 'product.batches', fields: [['lot', 'text'], ['status', 'batchStatuses']] }, ['product.marketActionAssessment', 'text']],
  },
  { section: 'classification', rows: [['classification.proposed', 'classifications'], ['classification.justification', 'text']] },
  { section: 'impact', rows: IMPACT_AREAS.flatMap((area): ContentRow[] => [[`impact.${area}.answer`, 'answers'], [`impact.${area}.notes`, 'text']]) },
  {
    section: 'investigation',
    rows: [
      ['investigation.method', 'investigationMethods'],
      ['investigation.rootCauseCategory', 'rootCauseCategories'],
      ['investigation.rootCauseStatement', 'text'],
      ['investigation.systemicCausesExcluded', 'text'],
      ['investigation.closedOn', 'date'],
    ],
  },
  {
    section: 'capa',
    rows: [
      {
        list: 'capa.actions',
        fields: [['type', 'capaActionTypes'], ['status', 'capaActionStatuses'], ['description', 'text'], ['ownerFunction', 'text'], ['dueOn', 'date'], ['completedOn', 'date']],
      },
      ['capa.effectiveness.criterion', 'text'],
      ['capa.effectiveness.method', 'text'],
      ['capa.effectiveness.plannedOn', 'date'],
      ['capa.effectiveness.notNeededJustification', 'text'],
      ['capa.notApplicable', 'text'],
    ],
  },
];

const getAt = (value: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((current, key) => (current !== null && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined), value);

/** The report of an approved QA review in one language: the PDF's bytes and their hashes. */
export function renderReport(model: ReportModelV1, locale: Locale): RenderedReport {
  const { icc } = loadAssets();
  const t = REPORT_CATALOGS[locale];
  const contentSha256 = reportContentSha256(model);
  // Two passes: the first counts what the header's notice says (characters without a glyph, strings
  // shown with ActualText), the second draws with the header sized for that notice.
  const counted = compose(model, locale, contentSha256, null);
  const { pages, fonts } = compose(model, locale, contentSha256, noticeOf(t, counted.fonts));
  const missingGlyphs = fonts.reduce((n, f) => n + f.missing, 0);
  const title = `${BRAND} · ${t.title} · ${model.case.reference}`;
  const bytes = writePdf({
    pages: pages.map((page) => page.content),
    fonts,
    forms: [WORDMARK_FORM],
    icc,
    id: contentSha256.slice(0, 32),
    title,
    language: PDF_LANGUAGE[locale],
    producer: `Mezq ${REPORT_TEMPLATE_VERSION}`,
    createdAt: model.signatures.approval.signedAt,
    mezq: { aiContent: true, contentSha256, recordSha256: model.review.recordSha256, reportTemplateVersion: REPORT_TEMPLATE_VERSION },
  });
  return { bytes, fileSha256: createHash('sha256').update(bytes).digest('hex'), contentSha256, missingGlyphs, pages: pages.length };
}

const plural = (forms: { one: string; other: string }, count: number) => fill(count === 1 ? forms.one : forms.other, { count });

/** Page numbers in order, runs of them as a range: 4–7, 9. */
function pageRanges(pages: readonly number[]): string {
  const runs: [number, number][] = [];
  for (const page of pages) {
    const last = runs.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else runs.push([page, page]);
  }
  return runs.map(([from, to]) => (from === to ? String(from) : `${from}–${to}`)).join(', ');
}

/**
 * What the header warns about, in plain words, or null when there is nothing to say: characters
 * without a glyph, and what copied text keeps. The exceptions (format characters, right-to-left
 * order, characters copied as U+FFFD) are named only when the report has them.
 */
function noticeOf(t: ReportCatalog, fonts: FontUse[]): string | null {
  const sum = (key: 'missing' | 'substituted' | 'formats' | 'rightToLeft') => fonts.reduce((n, f) => n + f[key], 0);
  const [missing, substituted, formats, rightToLeft] = [sum('missing'), sum('substituted'), sum('formats'), sum('rightToLeft')];
  const n = t.notice;
  const exceptions = [...(formats ? [plural(n.formats, formats)] : []), ...(rightToLeft ? [n.rightToLeft] : []), ...(substituted ? [plural(n.substituted, substituted)] : [])];
  if (!missing && !exceptions.length) return null;
  const list = exceptions.length > 1 ? `${exceptions.slice(0, -1).join(', ')}${n.and}${exceptions.at(-1)}` : exceptions[0];
  return [n.label, ...(missing ? [plural(n.missing, missing)] : []), list === undefined ? n.copied : fill(n.copiedExcept, { exceptions: list })].join(' ');
}

/** The report laid out on pages with fresh fonts (each render registers its own glyphs), the header's notice drawn when given. */
function compose(model: ReportModelV1, locale: Locale, contentSha256: string, notice: string | null): { pages: Page[]; fonts: FontUse[] } {
  const { sans, sansBold, mono } = loadAssets();
  const fonts = { sans: new FontUse(sans, 'F1'), bold: new FontUse(sansBold, 'F2'), mono: new FontUse(mono, 'F3') };
  const t = REPORT_CATALOGS[locale];

  const style = (font: FontUse, size: number, color: Rgb = INK): Style => ({ font, size, color });
  const S = {
    title: style(fonts.bold, 17),
    h1: style(fonts.bold, 12.5),
    h2: style(fonts.bold, 10),
    body: style(fonts.sans, 9),
    strong: style(fonts.bold, 9),
    label: style(fonts.sans, 8, MUTED),
    note: style(fonts.sans, 7.5, MUTED),
    mono: style(fonts.mono, 7.5),
    running: style(fonts.sans, 7.5, MUTED),
    warning: style(fonts.bold, 7.5),
  };
  const run = (text: string, s: Style = S.body): Run => ({ text, style: s });

  const blocks: Block[] = [];
  const h1 = (text: string) => blocks.push({ kind: 'text', runs: [run(text, S.h1)], before: 20, keep: true }, { kind: 'rule', keep: true });
  const h2 = (...runs: Run[]) => blocks.push({ kind: 'text', runs, before: 12, keep: true });
  const p = (runs: Run[] | string, before = 4) => blocks.push({ kind: 'text', runs: typeof runs === 'string' ? [run(runs)] : runs, before });
  /** A note; `keep` holds it, whole, with what follows. */
  const note = (text: string, keep = false) => blocks.push({ kind: 'text', runs: [run(text, S.note)], before: 2, keep, whole: keep });
  const kv = (label: string, value: Run[] | string) => blocks.push({ kind: 'row', label: [run(label, S.label)], value: typeof value === 'string' ? [run(value)] : value, before: 3 });
  const kvMono = (label: string, value: string) => kv(label, [run(value, S.mono)]);
  const caption = (label: string) => blocks.push({ kind: 'text', runs: [run(label, S.label)], before: 4, keep: true });
  /** A quote under a left rule, whole; `keep` holds it with what follows. */
  const quote = (text: string, before = 2, keep = false) => blocks.push({ kind: 'text', runs: [run(fill(t.quoted, { text }))], before, quote: true, keep, whole: keep });

  const none = t.none;
  const orNone = (value: string | null | undefined) => (value === null || value === undefined || value === '' ? none : value);
  const instant = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
  const name = (person: ReportPerson) => person.name ?? fill(t.unnamed, { id: person.userId });
  const personRole = (person: ReportPerson, role: Role) => fill(t.person, { name: name(person), role: t.roles[role] });
  const hashed = (template: string, version: string | number | null, hash: string | null) => (version === null || hash === null ? none : fill(template, { version, hash }));
  const signer = (s: { name: string; email: string | null }) => fill(t.signatures.signer, { name: s.name, email: s.email ?? t.signatures.unknownEmail });
  /** How a linked document entered the evaluation: whole only when no page of it lacked its text, and said to be unknown when that was not recorded. */
  const contextOf = (d: ReportDocument): string => {
    const context = t.documents.contexts[d.context];
    const { gaps } = t.documents;
    if (d.pagesWithoutText === null) return d.context === 'whole' ? gaps.unknown.whole : fill(gaps.unknown.also, { context });
    if (d.pagesWithoutText.length === 0) return context;
    const forms = d.context === 'whole' ? gaps.whole : gaps.also;
    return fill(d.pagesWithoutText.length === 1 ? forms.one : forms.other, { context, pages: pageRanges(d.pagesWithoutText) });
  };
  const proposalValue = (v: string) => (t.proposals.values as Record<string, string>)[v] ?? v;

  const fieldLabel = (path: string): string => {
    const fields = t.content.fields as Record<string, string>;
    const row = /^(event\.immediateActions|product\.batches|capa\.actions)\[(\d+)\](?:\.(.+))?$/.exec(path);
    if (row) {
      const [, list, index, field] = row as unknown as [string, ListPath, string, string | undefined];
      const rowLabel = fill(t.content.rows[list], { n: Number(index) + 1 });
      return field ? `${rowLabel} · ${fields[`${list}[].${field}`] ?? field}` : rowLabel;
    }
    return fields[path] ?? path;
  };
  // Every leaf of the content is a string or null (caseContentV1): anything else prints as blank.
  const fieldValue = (value: unknown, kind: FieldKind): Run[] =>
    typeof value !== 'string' || value === '' ? [run(none)] : [run(kind === 'text' || kind === 'date' ? value : ((t.content.options[kind] as Record<string, string>)[value] ?? value))];
  const documentName = (versionId: string) => model.revision.documents.find((d) => d.versionId === versionId)?.name ?? versionId;

  /** A rule's text: its parameters in words. A placeholder the result does not carry throws (fill), never prints blank. */
  const ruleText = (key: RuleMessageKey, params: Record<string, string | number>, target: string | null): string => {
    const [, , ruleId, outcome] = key.split('.') as [string, string, keyof ReportCatalog['rules'], 'passed' | 'failed' | 'not_applicable'];
    const word = (value: string | number, labels: Record<string, string>) => labels[String(value)] ?? String(value);
    const words: Record<string, (value: string | number) => string> = {
      role: (v) => word(v, t.documents.roles),
      state: (v) => word(v, t.documents.states),
      status: (v) => word(v, t.content.options.batchStatuses).toLowerCase(),
      classification: (v) => word(v, t.content.options.classifications).toLowerCase(),
      earlier: (v) => fieldLabel(String(v)),
      later: (v) => fieldLabel(String(v)),
    };
    const filled: Record<string, string | number> = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, words[k]?.(v) ?? v]));
    if (target !== null) filled.target = target.startsWith('document:') ? documentName(target.slice('document:'.length)) : fieldLabel(target);
    return fill(t.rules[ruleId][outcome], filled);
  };

  const anchorText = (a: ReportAnchor): string => {
    const f = t.findings;
    const section = a.sectionPath.join(' › ') || undefined;
    if (a.kind === 'case_field') return fill(f.anchorField, { field: a.path ? fieldLabel(a.path) : none });
    if (a.kind === 'corpus' && a.corpus) {
      // The state frozen in the corpus release the evaluation used (CRP-D4), never today's: the label names that release.
      const state = (f.regulatoryStates as Record<string, string>)[a.corpus.state] ?? a.corpus.state;
      return [fill(f.anchorCorpus, { code: a.corpus.sourceCode, title: a.corpus.sourceTitle, edition: a.corpus.edition, release: model.evaluation.corpusRelease.number, state }), section].filter(Boolean).join(' · ');
    }
    const d = a.document;
    const role = a.kind === 'sop' ? f.anchorSop : a.role ? t.documents.roles[a.role] : undefined;
    const version = d ? [d.name, fill(f.anchorVersion, { number: d.number }), ...(d.current ? [] : [f.anchorNotCurrent])] : [f.anchorUnknown];
    const pages = a.pageLabelStart ? fill(f.anchorPages, { pages: a.pageLabelEnd && a.pageLabelEnd !== a.pageLabelStart ? `${a.pageLabelStart}–${a.pageLabelEnd}` : a.pageLabelStart }) : undefined;
    return [role, ...version, section, pages].filter(Boolean).join(' · ');
  };

  const citation = (c: ReportCitation, fromModel: boolean) => {
    // A quote, its anchor, its attribution and its note never part across pages (unless they fill more than one).
    quote(c.quote, 6, true);
    note(anchorText(c.anchor), true);
    // ICH asks that a modified text says so (CRP-D2): the extract is marked, with ICH's attribution in full.
    if (c.anchor.corpus) note([...(c.anchor.corpus.licence === 'ich-reuse' ? [t.findings.adaptedExtract] : []), fill(t.findings.attribution, { text: c.anchor.corpus.attribution })].join(' · '), true);
    note(fromModel ? t.findings.citationNote : t.findings.manualCitationNote);
  };

  // ----- Title and 1. Summary, with what was decided -----
  blocks.push({ kind: 'text', runs: [run(t.title, S.title)] });
  p([run(`${model.organization.name} · ${model.case.reference} · ${fill(t.summary.revisionValue, { number: model.revision.number })}`, S.strong)], 6);
  h1(t.sections.summary);
  const dd = t.decided;
  const count = <T,>(items: T[], test: (item: T) => boolean) => items.filter(test).length;
  const decided = model.findings.flatMap((f) => (f.decision ? [f.decision.decision] : []));
  h2(run(dd.title, S.h2));
  kv(dd.findings, fill(dd.findingsValue, { total: model.findings.length, model: count(model.findings, (f) => f.origin === 'model'), rule: count(model.findings, (f) => f.origin === 'rule'), manual: count(model.findings, (f) => f.origin === 'manual') }));
  kv(dd.decisions, fill(dd.decisionsValue, { accepted: count(decided, (d) => d === 'accepted'), rejected: count(decided, (d) => d === 'rejected'), corrected: count(decided, (d) => d === 'corrected') }));
  const recommendation = model.proposals.find((proposal) => proposal.section === 'recommendation');
  const insufficient = model.sections.filter((s) => s.status === 'insufficient_evidence');
  kv(
    dd.recommendation,
    recommendation
      ? [
          run(`${t.marks.ai} · `, S.strong),
          run(
            recommendation.decision.correctedValue === null
              ? fill(dd.recommendationValue, { value: proposalValue(recommendation.aiValue), decision: t.decisions.values[recommendation.decision.decision] })
              : fill(dd.recommendationCorrected, { value: proposalValue(recommendation.aiValue), corrected: proposalValue(recommendation.decision.correctedValue) }),
          ),
        ]
      : insufficient.some((s) => s.section === 'recommendation')
        ? t.findings.insufficient
        : none,
  );
  h2(run(t.summary.identification, S.h2));
  const header = model.revision.content.header;
  kv(t.summary.organization, model.organization.name);
  kvMono(t.summary.case, model.case.reference);
  kv(t.summary.externalReference, orNone(header.externalReference));
  kv(t.summary.caseTitle, orNone(header.title));
  kv(t.summary.revision, fill(t.summary.revisionValue, { number: model.revision.number }));
  kvMono(t.summary.revisionSha256, model.revision.contentSha256);
  kvMono(t.summary.review, model.review.id);
  kv(t.summary.reviewState, t.summary.approved);
  kv(t.summary.submission, fill(t.summary.submissionValue, { number: model.review.submissionNumber }));
  kvMono(t.summary.recordSha256, model.review.recordSha256);
  kvMono(t.summary.template, REPORT_TEMPLATE_VERSION);
  kvMono(t.summary.contentSha256, contentSha256);
  kv(t.summary.auditHead, [run(fill(t.summary.auditHeadValue, { seq: model.auditHead.seq }), S.mono)]);
  kvMono(t.summary.auditHash, model.auditHead.hash);
  kvMono(t.summary.auditEvent, model.auditHead.eventId);
  kv(t.summary.contentLanguage, t.languages[header.language]);
  note(t.summary.originalLanguage);
  for (const text of t.disclaimer) p([run(text, S.strong)], 6);

  // ----- 2. Signatures and submissions -----
  h1(t.sections.signatures);
  const signature = (s: SignatureView) => {
    const meaning = signatureMeaning(s.meaningCode, s.meaningVersion);
    h2(run(meaning[locale].label, S.h2));
    kv(t.signatures.name, signer({ name: s.signerName, email: s.signerEmail }));
    kv(t.signatures.role, t.roles[s.signerRole]);
    kv(t.signatures.signedAt, instant(s.signedAt));
    kv(t.signatures.method, t.signatures.methods[s.method]);
    kv(t.signatures.meaningVersion, fill(t.signatures.meaningVersionValue, { version: s.meaningVersion, language: t.languages[s.meaningLocale] }));
    caption(t.signatures.meaning);
    quote(s.meaningText, 2, true);
    caption(t.signatures.declaration);
    quote(signatureDeclaration(s.declarationVersion, s.meaningLocale), 2, true);
    note(fill(t.signatures.signedText, { language: t.languages[s.meaningLocale] }));
    if (s.meaningLocale !== locale) {
      caption(t.signatures.translatedMeaning);
      quote(signatureMeaningText(s.meaningCode, s.meaningVersion, locale, { ref: model.case.reference, n: model.revision.number }), 2, true);
      caption(t.signatures.translatedDeclaration);
      quote(signatureDeclaration(s.declarationVersion, locale), 2, true);
      note(t.signatures.translationNote);
    }
    kvMono(t.signatures.recordSha256, s.recordSha256);
    kvMono(t.signatures.manifestSha256, s.manifestSha256);
    if (s.previousSignatureSha256 !== null) kvMono(t.signatures.previousSignatureSha256, s.previousSignatureSha256);
  };
  signature(model.signatures.review);
  signature(model.signatures.approval);
  const submission = (s: ReportSubmission) => {
    kv(fill(t.signatures.submission, { number: s.number }), fill(t.signatures.submissionValue, { signer: signer(s.signedBy), role: t.roles[s.role], at: instant(s.signedAt) }));
    kvMono(t.summary.recordSha256, s.recordSha256);
    if (s.returned) {
      kv(t.signatures.returnedBy, `${personRole(s.returned.by, s.returned.role)} · ${instant(s.returned.at)}`);
      kv(t.signatures.returnReason, s.returned.reason);
    }
  };
  h2(run(t.signatures.submissions, S.h2));
  note(fill(t.signatures.submissionsScope, { number: model.revision.number }), true);
  model.submissions.forEach(submission);
  for (const earlier of model.earlierReviews) {
    h2(run(t.signatures.earlier, S.h2));
    note(t.signatures.earlierNote, true);
    kvMono(t.signatures.earlierReview, earlier.id);
    kvMono(t.signatures.earlierEvaluation, earlier.evaluationId);
    earlier.submissions.forEach(submission);
  }

  // ----- 3. Snapshot: content, documents by reference, rule run -----
  h1(t.sections.snapshot);
  note(t.summary.originalLanguage, true);
  for (const { section, rows } of CONTENT) {
    h2(run(t.content.sections[section], S.h2));
    for (const row of rows) {
      if (Array.isArray(row)) {
        kv(t.content.fields[row[0]], fieldValue(getAt(model.revision.content, row[0]), row[1]));
        continue;
      }
      const items = getAt(model.revision.content, row.list) as Record<string, unknown>[];
      if (!items.length) kv(fieldLabel(row.list), t.content.noRows[row.list]);
      items.forEach((item, i) => {
        for (const [field, kind] of row.fields) kv(fieldLabel(`${row.list}[${i}].${field}`), fieldValue(item[field], kind));
      });
    }
  }
  h2(run(t.documents.title, S.h2));
  note(t.documents.byReference, true);
  if (!model.revision.documents.length) p(t.documents.none);
  for (const d of model.revision.documents) {
    kv([t.documents.roles[d.role], ...(d.evidenceKind ? [t.documents.evidenceKinds[d.evidenceKind]] : [])].join(' · '), [run(d.name, S.strong)]);
    kv(t.documents.version, fill(t.documents.versionValue, { number: d.versionNumber }));
    kvMono(t.documents.sha256, d.sha256);
    kv(t.documents.context, contextOf(d));
  }
  h2(run(t.ruleRun.title, S.h2));
  kvMono(t.ruleRun.ruleset, fill(t.ruleRun.rulesetValue, { version: model.ruleRun.rulesetVersion, hash: model.ruleRun.rulesetSha256 }));
  kvMono(t.ruleRun.inputSha256, model.ruleRun.inputSha256);
  kv(t.ruleRun.submittedAt, instant(model.ruleRun.submittedAt));
  caption(t.ruleRun.failed);
  if (!model.ruleRun.failed.length) p(t.ruleRun.noFailed);
  for (const r of model.ruleRun.failed) {
    const meta = [t.findings.severities[r.severity], ...(r.blocking ? [t.ruleRun.blocking] : [])].join(' · ');
    kv(fill(t.marks.rule, { rule: r.ruleId }), [run(`${meta} · `, S.label), run(ruleText(r.messageKey, r.params, r.target))]);
  }

  // ----- 4. Evaluations of the revision -----
  h1(t.sections.evaluations);
  const e = t.evaluations;
  model.evaluations.forEach((ev, i) => {
    h2(run(fill(e.evaluation, { number: i + 1 }), S.h2), ...(ev.id === model.evaluation.id ? [run(` · ${e.reviewedMark}`, S.label)] : []));
    kvMono(e.id, ev.id);
    kv(e.requestedBy, name(ev.requestedBy));
    kv(e.requestedAt, instant(ev.requestedAt));
    kv(e.reason, orNone(ev.reason));
    kv(e.state, e.states[ev.state]);
    for (const r of ev.runs) {
      kv(fill(e.runNumber, { number: r.number }), e.states[r.state]);
      // The first run is the request above; each later one was asked for again, by someone and for a reason.
      if (r.number > 1) {
        kv(e.rerunBy, fill(e.rerunByValue, { name: name(r.requestedBy), at: instant(r.requestedAt) }));
        kv(e.rerunReason, orNone(r.reason));
      }
      if (r.errorCode !== null) kvMono(e.errorCode, r.errorCode);
    }
  });
  const ev = model.evaluation;
  h2(run(e.reviewed, S.h2));
  kvMono(e.id, ev.id);
  kv(e.language, t.languages[ev.language]);
  kvMono(e.run, ev.runId);
  kvMono(e.profile, hashed(e.versionValue, ev.profile.id, ev.profile.hash));
  for (const c of ev.calls) {
    const status = (e.callStatuses as Record<string, string>)[c.status] ?? c.status;
    kv(fill(e.call, { attempt: c.attempt }), fill(e.callValue, { status, provider: orNone(c.provider), model: orNone(c.model) }));
  }
  kvMono(e.prompt, hashed(e.versionValue, ev.prompt.version, ev.prompt.sha256));
  kvMono(e.outputSchema, hashed(e.versionValue, ev.outputSchema.version, ev.outputSchema.sha256));
  kvMono(e.retrieval, ev.retrievalVersion);
  kvMono(e.corpusRelease, fill(e.corpusReleaseValue, { number: ev.corpusRelease.number, hash: ev.corpusRelease.manifestSha256 }));
  kvMono(e.ruleset, hashed(e.versionValue, ev.ruleset.version, ev.ruleset.sha256));
  kvMono(e.snapshotSha256, ev.snapshotSha256);
  kvMono(e.inputSha256, ev.inputSha256);
  kvMono(e.outputSha256, ev.outputSha256);
  kvMono(e.resultSha256, ev.resultSha256);
  kv(e.pseudonymization, ev.pseudonymization.enabled ? fill(e.pseudonymizationOn, { count: ev.pseudonymization.termCount, scheme: ev.pseudonymization.schemeVersion }) : e.pseudonymizationOff);
  const gaps = model.revision.documents.map((d) => d.pagesWithoutText);
  kv(e.truncated, ev.contextTruncated ? t.yes : gaps.some((pages) => pages !== null && pages.length > 0) ? e.truncatedGaps : gaps.includes(null) ? e.truncatedUnknown : t.no);
  if (ev.contextTruncated) note(e.truncatedNote);

  // ----- 5. Section proposals -----
  h1(t.sections.proposals);
  note(t.aiMarked, true);
  const d = t.decisions;
  if (!model.proposals.length) p(t.proposals.none);
  for (const proposal of model.proposals) {
    h2(run(`${t.marks.ai} · `, S.h2), run(t.proposals.sections[proposal.section], S.h2));
    kv(t.proposals.aiValue, [run(`${t.marks.ai} · `, S.strong), run(proposalValue(proposal.aiValue))]);
    kv(d.decision, d.values[proposal.decision.decision]);
    if (proposal.decision.correctedValue !== null) kv(t.proposals.correctedValue, proposalValue(proposal.decision.correctedValue));
    kv(d.comment, orNone(proposal.decision.comment));
    kv(d.decidedBy, personRole(proposal.decision.decidedBy, proposal.decision.decidedRole));
    kv(d.decidedAt, instant(proposal.decision.decidedAt));
  }
  if (insufficient.length) {
    h2(run(t.proposals.insufficient, S.h2));
    note(t.proposals.insufficientNote, true);
    for (const s of insufficient) kv(t.findings.sections[s.section], t.findings.insufficient);
  }

  // ----- 6. Findings -----
  h1(t.sections.findings);
  note(t.aiMarked, true);
  const f = t.findings;
  if (!model.findings.length) p(f.none);
  model.findings.forEach((finding: ReportFinding, i) => {
    const origin = finding.origin === 'model' ? t.marks.ai : finding.origin === 'rule' ? fill(t.marks.rule, { rule: finding.ruleRef?.ruleId ?? none }) : t.marks.manual;
    h2(run(`${fill(f.finding, { number: i + 1 })} · `, S.h2), run(origin, S.h2));
    kv(f.origin, [run(origin, S.strong), ...(finding.aiGenerated && finding.origin !== 'model' ? [run(` · ${t.marks.ai}`, S.strong)] : [])]);
    kv(f.section, f.sections[finding.section]);
    kv(f.kind, f.kinds[finding.kind]);
    kv(f.severity, f.severities[finding.severity]);
    if (finding.downgraded) {
      p([run(f.insufficient, S.strong)]);
      note(f.insufficientNote);
    }
    const statement = finding.messageKey ? ruleText(finding.messageKey, finding.params ?? {}, finding.ruleRef?.target ?? null) : orNone(finding.statement);
    kv(finding.decision?.decision === 'corrected' ? f.statementOriginal : f.statement, statement);
    if (finding.citations.length) caption(f.citations);
    for (const c of finding.citations) citation(c, finding.origin !== 'manual');
    if (finding.decision) {
      const dec = finding.decision;
      kv(d.decision, [run(finding.downgraded && dec.decision !== 'corrected' ? d.downgradedValues[dec.decision] : d.values[dec.decision], S.strong)]);
      if (dec.correctedStatement !== null) kv(f.correctedStatement, dec.correctedStatement);
      if (dec.correctedSeverity !== null) kv(f.correctedSeverity, `${f.severities[dec.correctedSeverity]} (${f.original}: ${f.severities[finding.severity].toLowerCase()})`);
      kv(d.comment, orNone(dec.comment));
      kv(d.decidedBy, personRole(dec.decidedBy, dec.decidedRole));
      kv(d.decidedAt, instant(dec.decidedAt));
    }
    if (finding.author) {
      kv(f.author, personRole(finding.author.by, finding.author.role));
      kv(d.decidedAt, instant(finding.author.at));
    }
  });

  // ----- 7. Questions and 8. Verification -----
  h1(t.sections.questions);
  note(t.aiContent, true);
  note(t.questions.note, true);
  if (!model.questions.length) p(none);
  for (const q of model.questions) p([run(`${t.marks.ai} · `, S.strong), run(q)]);
  h1(t.sections.verification);
  p(fill(t.verification[0] as string, {}));
  p([run(fill(t.verification[1] as string, { hash: contentSha256 }))]);
  p(fill(t.verification[2] as string, { seq: model.auditHead.seq }));

  // ----- Running header and footer -----
  const width = A4.width - 2 * MARGIN;
  const noticeLines: Line[] = notice === null ? [] : breakLines([run(notice, S.warning)], width);
  const ruleAt = (logo: number) => HEADER.top + logo + 6 + noticeLines.length * HEADER.noticeLeading + 2;
  const frame: Frame = {
    width: A4.width,
    height: A4.height,
    firstTop: ruleAt(HEADER.firstLogo) + 14,
    top: ruleAt(HEADER.logo) + 14,
    bottom: A4.height - 60,
    left: MARGIN,
    right: A4.width - MARGIN,
    labelWidth: 140,
    gap: 12,
    ruleColor: RULE,
  };
  const running = `${BRAND} · ${t.title} · ${model.case.reference}`;
  const pages = layOut(blocks, frame, (page, number, count) => {
    const logo = number === 1 ? HEADER.firstLogo : HEADER.logo;
    page.graphics(placeWordmark(MARGIN, HEADER.top, logo, A4.height), 'header');
    const baseline = HEADER.top + (logo * WORDMARK_BOX.ascent) / WORDMARK_BOX.height;
    page.text(A4.width - MARGIN - S.running.font.width(running, S.running.size), baseline, running, S.running, 'header');
    noticeLines.forEach((line, i) => drawLine(page, line, MARGIN, HEADER.top + logo + 6 + i * HEADER.noticeLeading, 'header'));
    page.line(MARGIN, ruleAt(logo), A4.width - MARGIN, ruleAt(logo), 0.5, RULE, 'header');
    page.text(MARGIN, A4.height - 34, fill(t.footer, { reference: model.case.reference, number: model.revision.number, hash: contentSha256.slice(0, 12), page: number, pages: count }), S.running, 'footer');
  });
  return { pages, fonts: [fonts.sans, fonts.bold, fonts.mono] };
}
