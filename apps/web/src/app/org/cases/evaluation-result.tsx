import { FINDING_SECTIONS, type CitationView, type CitedPassageView, type EvaluationDetail, type EvaluationState, type FindingKind, type FindingSection, type FindingView } from '@mezq/contracts/evaluations';
import type { CaseDetail, RevisionView } from '@mezq/contracts/cases';
import { Check, Circle, CircleDot } from 'lucide-react';
import { useId, useState, type ReactNode, type Ref } from 'react';
import { FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, plural, useLocale, useMessages, type Locale, type Messages } from '~/i18n';
import { Link } from 'react-router';
import { formatList, formatPages, formatUsd } from '../../format.ts';
import { knownUnread, notReadWhole } from './evaluation-data.ts';
import { runErrorText } from './evaluation-text.ts';
import { pathLabel } from './fields.ts';
import { useLinkedDocuments, versionName } from './linked-documents.tsx';
import { passageParts } from './passage-parts.ts';
import { ruleText } from './rule-text.ts';

// What an evaluation shows (stage E4, «Interfaz»): its progress while it runs, and once it ends its
// result marked as AI, its unknown outcome or its failure. Every word comes from the catalogs; the
// API carries codes and identifiers only. Nothing here closes, approves or releases anything.

const STATE_VARIANT: Record<EvaluationState, 'info' | 'success' | 'danger' | 'warning'> = {
  queued: 'info',
  retrieving: 'info',
  dispatched: 'info',
  completed: 'success',
  failed: 'danger',
  outcome_unknown: 'warning',
};
// DESIGN.md §3: omission is a warning, a contradiction danger, missing evidence info.
export const KIND_VARIANT: Record<FindingKind, 'warning' | 'danger' | 'info' | 'neutral'> = { gap: 'warning', contradiction: 'danger', missing_evidence: 'info', observation: 'neutral', risk: 'warning' };
const STEPS = ['queued', 'retrieving', 'dispatched', 'completed'] as const;
/** The sections that carry a value of their own (`proposed`, `strength`, `adequacy`, `proposal`). */
const VALUED: Partial<Record<FindingSection, keyof Messages['app']['evaluation']['valueLabels']>> = { classification: 'classification', root_cause: 'root_cause', capa: 'capa', recommendation: 'recommendation' };

export function EvaluationStateBadge({ state }: { state: EvaluationState }) {
  return <Badge variant={STATE_VARIANT[state]}>{useMessages().app.evaluation.states[state]}</Badge>;
}

/**
 * Queued, finding evidence, generating, completed: where a running evaluation is. Focusable, so the
 * page can take the user here after asking; the page's one live region announces how it ends.
 */
export function EvaluationProgress({ state, ref }: { state: EvaluationState; ref?: Ref<HTMLElement> }) {
  const t = useMessages().app.evaluation;
  const at = STEPS.indexOf(state as (typeof STEPS)[number]);
  return (
    <section ref={ref} tabIndex={-1} aria-label={t.progressLabel} className="grid gap-3 rounded-lg border bg-card p-5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
      <ol className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        {STEPS.map((step, i) => {
          const done = i < at;
          const current = i === at;
          const Icon = done ? Check : current ? CircleDot : Circle;
          return (
            <li key={step} aria-current={current ? 'step' : undefined} className={current ? 'flex items-center gap-1.5 font-medium' : done ? 'flex items-center gap-1.5' : 'flex items-center gap-1.5 text-muted-foreground'}>
              <Icon aria-hidden className="size-4" />
              <span className="sr-only">{fill(done ? t.stepDone : current ? t.stepCurrent : t.stepPending, { step: t.step[step] })}</span>
              <span aria-hidden>{t.step[step]}</span>
            </li>
          );
        })}
      </ol>
      <p className="text-xs text-muted-foreground">{t.progressNote}</p>
    </section>
  );
}

/**
 * A terminal evaluation: its result, or why it has none with `next` beside it (the «Run again»
 * button, or what to do instead). These blocks stay on screen: they are not alerts.
 */
export function EvaluationResult({ detail, caseDetail, slug, next }: { detail: EvaluationDetail; caseDetail: CaseDetail; slug: string; next?: ReactNode }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const { evaluation } = detail;
  if (evaluation.state === 'outcome_unknown') {
    return (
      <div className="grid gap-3 rounded-lg border border-warning-border bg-warning-surface p-5 text-sm text-warning">
        <p className="font-medium">{t.outcomeUnknown}</p>
        {detail.cost.reservedMicroUsd > 0 && <p>{fill(t.reserved, { amount: formatUsd(locale, detail.cost.reservedMicroUsd) })}</p>}
        {next}
      </div>
    );
  }
  if (evaluation.state === 'failed') {
    return (
      <div className="grid gap-3 rounded-lg border border-danger-border bg-danger-surface p-5 text-sm text-danger">
        <p className="font-medium">{t.failed}</p>
        <p>{runErrorText(m, evaluation.currentRun.errorCode)}</p>
        {next}
      </div>
    );
  }
  return <Completed detail={detail} caseDetail={caseDetail} slug={slug} />;
}

/** The name of a linked document's version, for the rules' targets: the library's name and its version number. `links` are those of the revision that was evaluated. */
export function useDocumentName(slug: string, links: RevisionView['documents']): (versionId: string) => string {
  const m = useMessages();
  const docs = useLinkedDocuments(slug, links.map((l) => l.documentId));
  return (versionId: string) => versionName(m, docs, links.find((l) => l.versionId === versionId));
}

function Completed({ detail, caseDetail, slug }: { detail: EvaluationDetail; caseDetail: CaseDetail; slug: string }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const { evaluation, versions } = detail;
  const counts = evaluation.currentRun.counts;
  const documentName = useDocumentName(slug, caseDetail.head.documents);
  const passages = new Map(detail.passages.map((p) => [p.handle, p]));
  return (
    <div className="grid gap-6">
      <AiBand />
      <NotReadWhole slug={slug} detail={detail} />
      <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        {(
          [
            [t.model, versions.profileId],
            [t.prompt, versions.promptVersion],
            [t.release, versions.corpusReleaseNumber === null ? t.none : fill(t.releaseNumber, { number: versions.corpusReleaseNumber })],
            [t.ruleset, versions.rulesetVersion ?? t.none],
            [t.cost, formatUsd(locale, detail.cost.costMicroUsd)],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="grid gap-1">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="font-mono text-xs leading-6">{value}</dd>
          </div>
        ))}
      </dl>
      {counts && counts.claims > 0 && counts.downgradedClaims * 2 > counts.claims && (
        <FormMessage tone="info" live={false}>
          {t.mostlyDowngraded}
        </FormMessage>
      )}
      <div className="divide-y rounded-lg border bg-card">
        {FINDING_SECTIONS.map((section) => (
          <Section
            key={section}
            section={section}
            detail={detail}
            render={(f, insufficient) => <Finding key={f.id} finding={f} sectionInsufficient={insufficient} passages={passages} language={evaluation.language} documentName={documentName} />}
          />
        ))}
      </div>
      {detail.questions.length > 0 && (
        <section aria-labelledby="evaluation-questions" className="grid gap-2">
          <h3 id="evaluation-questions" className="text-sm font-semibold">
            {t.questions}
          </h3>
          <p className="text-xs text-muted-foreground">{t.questionsNote}</p>
          <ul lang={evaluation.language} className="grid list-disc gap-1 pl-5 text-sm">
            {detail.questions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** AI Act art. 50 (decision 0006): every result of an evaluation, and the review of one, says what it is, always, before anything else (DESIGN.md §9). */
export function AiBand() {
  const t = useMessages().app.evaluation;
  return (
    <p role="note" className="flex flex-wrap items-center gap-2 rounded-lg border border-info-border bg-info-surface px-4 py-3 text-sm font-medium text-info">
      <Badge variant="info">{t.aiBadge}</Badge>
      {t.aiBand}
    </p>
  );
}

/**
 * Beside the band, wherever a result is read or decided on: each linked document the model did not
 * read whole, by name, and what it missed of it, so silence about it is not taken for an assessment.
 * Nothing when it read them all.
 */
export function NotReadWhole({ slug, detail }: { slug: string; detail: EvaluationDetail }) {
  const m = useMessages();
  const t = m.app.evaluation.notRead;
  const locale = useLocale();
  const id = useId();
  const documents = notReadWhole(detail.documents);
  if (documents.length === 0) return null;
  return (
    <section aria-labelledby={id} className="grid gap-2 rounded-lg border border-warning-border bg-warning-surface px-4 py-3 text-sm text-warning">
      <p id={id} className="font-medium">
        {documents.some(knownUnread) ? t.title : t.titleUnknown}
      </p>
      <ul className="grid list-disc gap-1 pl-5">
        {documents.map((d) => (
          <li key={d.versionId} className="break-words">
            {d.name === null || d.number === null ? (
              m.app.cases.documents.unknown
            ) : (
              <Link to={`/app/o/${slug}/documents/${d.documentId}`} className="font-medium underline underline-offset-4 hover:decoration-2">
                {`${d.name} · ${fill(m.app.documents.version, { number: d.number }).toLocaleLowerCase()}`}
              </Link>
            )}
            {'. '}
            {[
              ...(d.entered === 'whole' ? [] : [t[d.entered]]),
              // Of a document it received nothing of, its pages say nothing more.
              ...(d.entered === 'omitted' ? []
              : d.pagesWithoutText === null ? [t.pagesUnknown[d.entered]]
              : d.pagesWithoutText.length === 0 ? []
              : [fill(plural(locale, t.pages, d.pagesWithoutText.length), { pages: formatPages(locale, d.pagesWithoutText) })]),
            ].join(' ')}
          </li>
        ))}
      </ul>
      <p>{t.note}</p>
    </section>
  );
}

/** Beside the model's proposal of a status that a finding of high severity contradicts (EVL-D5): the value stays as it proposed it. */
export function RecommendationConflict() {
  const t = useMessages().app.evaluation;
  return <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-sm text-warning">{t.recommendationConflict}</p>;
}

/** In the QA review: the sections the model could not stand on verified text, which propose nothing to decide. */
export function InsufficientSections({ sections }: { sections: readonly FindingSection[] }) {
  const m = useMessages();
  const locale = useLocale();
  const id = useId();
  if (sections.length === 0) return null;
  const names = formatList(locale, sections.map((s) => m.app.evaluation.sections[s]));
  return (
    <section aria-labelledby={id} className="grid gap-2 rounded-lg border bg-card px-5 py-4 text-sm">
      <InsufficientChips />
      <p id={id}>{fill(m.app.review.insufficientSections, { sections: names })}</p>
      <p className="text-xs text-muted-foreground">{m.app.review.insufficientSectionsNote}</p>
    </section>
  );
}

/** «AI» and «Insufficient evidence», in one row: what the model could not stand on verified text. */
function InsufficientChips() {
  const t = useMessages().app.evaluation;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Badge variant="neutral">{t.aiBadge}</Badge>
      <Badge variant="neutral">{t.insufficient}</Badge>
    </span>
  );
}

function Section({ section, detail, render }: { section: FindingSection; detail: EvaluationDetail; render: (finding: FindingView, sectionInsufficient: boolean) => ReactNode }) {
  const t = useMessages().app.evaluation;
  const view = detail.sections.find((s) => s.section === section);
  const findings = detail.findings.filter((f) => f.section === section);
  // The model's verdict on the section; a rule's finding below it stands on its own.
  const insufficient = view?.status === 'insufficient_evidence';
  const valued = VALUED[section];
  const id = `evaluation-section-${section}`;
  return (
    <section aria-labelledby={id} className="grid gap-3 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={id} className="text-sm font-semibold">
          {t.sections[section]}
        </h3>
        {insufficient && <InsufficientChips />}
      </div>
      {/* A value stands only on verified text: an insufficient section shows none (EVL-D5). */}
      {valued && view?.value && !insufficient && (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="neutral">{t.aiBadge}</Badge>
          <span className="text-muted-foreground">{t.valueLabels[valued]}:</span>
          <span className="font-medium">{(t.values as Record<string, string>)[view.value] ?? t.none}</span>
        </p>
      )}
      {section === 'recommendation' && detail.recommendationConflict && <RecommendationConflict />}
      {insufficient && <p className="text-sm text-muted-foreground">{t.insufficientSection}</p>}
      {findings.length > 0 ? <ul className="grid gap-4">{findings.map((f) => render(f, insufficient))}</ul> : !insufficient && <p className="text-sm text-muted-foreground">{t.noFindings}</p>}
    </section>
  );
}

function Finding({
  finding: f,
  sectionInsufficient,
  passages,
  language,
  documentName,
}: {
  finding: FindingView;
  /** The section already carries «AI» and «Insufficient evidence»: a downgraded claim under it says only its sentence. */
  sectionInsufficient: boolean;
  passages: ReadonlyMap<string, CitedPassageView>;
  language: string;
  documentName: (versionId: string) => string;
}) {
  const t = useMessages().app.evaluation;
  const downgraded = f.origin === 'model' && f.support === 'insufficient_evidence';
  if (downgraded) {
    // Abstention (EVL-D5): the statement is kept, never shown as a conclusion; nor its kind and severity.
    return (
      <li className="grid gap-2 text-sm">
        {!sectionInsufficient && <InsufficientChips />}
        <p className="text-muted-foreground">{t.insufficientClaim}</p>
      </li>
    );
  }
  return (
    <li className="grid gap-2 text-sm">
      <FindingContent finding={f} passages={passages} language={language} documentName={documentName} />
    </li>
  );
}

/** What a finding says: the rule's text from the catalog, or the model's statement. */
export function findingText(m: Messages, locale: Locale, f: FindingView, documentName: (versionId: string) => string): string {
  return f.origin === 'rule' && f.ruleRef ? ruleText(m, locale, { ruleId: f.ruleRef.ruleId, outcome: 'failed', params: f.params ?? {}, target: f.ruleRef.target }, documentName) : (f.statement ?? '');
}

/**
 * A finding that stands on verified text (not downgraded), as E4 shows it and E5's review reuses it:
 * «Regla» or «IA» with its kind and severity, the rule's text from the catalog or the model's
 * statement, and its verified citations. `marks` replaces the origin chip (the review's «IA,
 * corrected by a person»).
 */
export function FindingContent({
  finding: f,
  passages,
  language,
  documentName,
  marks,
}: {
  finding: FindingView;
  passages: ReadonlyMap<string, CitedPassageView>;
  language: string;
  documentName: (versionId: string) => string;
  marks?: ReactNode;
}) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {marks ?? <Badge variant={f.origin === 'rule' ? 'outline' : 'neutral'}>{f.origin === 'rule' ? t.ruleBadge : t.aiBadge}</Badge>}
        <Badge variant={KIND_VARIANT[f.kind]}>{t.kinds[f.kind]}</Badge>
        <span className="text-xs text-muted-foreground">{t.severities[f.severity]}</span>
      </div>
      <p lang={f.origin === 'rule' ? undefined : language}>{findingText(m, locale, f, documentName)}</p>
      {f.citations
        .filter((c) => c.verified)
        .map((c) => (
          <Citation key={c.id} citation={c} passage={passages.get(c.passageHandle)} language={language} />
        ))}
    </>
  );
}

/**
 * Where a passage comes from, in words: the case's field; a linked document's role, or an SOP, with
 * the library document's name and the version the evaluation froze (and whether it is still the
 * current one), its section and pages; or the corpus text with its edition and state.
 */
export function anchorOf(m: Messages, p: CitedPassageView): string {
  const t = m.app.evaluation;
  if (p.kind === 'case_field') return fill(t.anchorField, { field: p.path ? pathLabel(m.app.cases, p.path) : t.none });
  if (p.kind === 'corpus' && p.corpus) {
    const state = (m.corpus.regulatory as Record<string, string>)[p.corpus.state] ?? t.none;
    return fill(t.anchorCorpus, { code: p.corpus.sourceCode, title: p.corpus.sourceTitle, edition: p.corpus.edition, state });
  }
  const d = p.document;
  const role = p.kind === 'sop' ? t.anchorSop : p.role ? m.app.cases.documents.roles[p.role] : undefined;
  const version = d ? [d.name, fill(t.anchorVersion, { number: d.number }), ...(d.current ? [] : [t.anchorNotCurrent])] : [t.anchorUnknown];
  const pages = p.pageLabelStart ? fill(t.anchorPages, { pages: p.pageLabelEnd && p.pageLabelEnd !== p.pageLabelStart ? `${p.pageLabelStart}–${p.pageLabelEnd}` : p.pageLabelStart }) : undefined;
  return [role, ...version, p.sectionPath.join(' › ') || undefined, pages].filter(Boolean).join(' · ');
}

/** A verified quote with its anchor; unfolded, the whole passage with the quote highlighted where it was found in clear (EVL-D5). */
export function Citation({ citation: c, passage, language }: { citation: Pick<CitationView, 'quote' | 'match'>; passage: CitedPassageView | undefined; language: string }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const [open, setOpen] = useState(false);
  const id = useId();
  const parts = passage && passageParts(passage.content, c.match);
  // A corpus text is in its own language, not the case's.
  const lang = passage?.corpus?.language ?? language;
  return (
    <div className="grid gap-1.5 border-l-2 border-border pl-3">
      <blockquote lang={lang} className="text-sm">
        {fill(t.quoted, { text: c.quote })}
      </blockquote>
      {passage && <p className="text-xs text-muted-foreground">{anchorOf(m, passage)}</p>}
      {passage?.corpus && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {/* ICH asks that a modified text says so (CRP-D2): the extract is marked, with ICH's attribution in full. */}
          {passage.corpus.licence === 'ich-reuse' && <Badge variant="outline">{t.adaptedExtract}</Badge>}
          <span>{fill(t.attribution, { text: passage.corpus.attribution })}</span>
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t.citationNote}</p>
      {passage && (
        <>
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {open ? t.hidePassage : t.showPassage}
          </Button>
          {open && (
            <div id={id} lang={lang} className="rounded-md bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">
              {parts ? (
                <>
                  {parts.before}
                  <mark className="rounded-sm bg-warning-surface text-foreground underline decoration-warning decoration-2 underline-offset-2">{parts.quote}</mark>
                  {parts.after}
                </>
              ) : (
                passage.content
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
