import { FINDING_SECTIONS, type CitationView, type CitedPassageView, type EvaluationDetail, type EvaluationState, type FindingKind, type FindingSection, type FindingView } from '@mezq/contracts/evaluations';
import type { CaseDetail } from '@mezq/contracts/cases';
import { Check, Circle, CircleDot } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages, type Messages } from '~/i18n';
import { formatUsd } from '../../format.ts';
import { runErrorText } from './evaluation-data.ts';
import { passageParts } from './passage-parts.ts';
import { pathLabel } from './fields.ts';
import { useLinkedDocuments, versionName } from './linked-documents.tsx';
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
const KIND_VARIANT: Record<FindingKind, 'warning' | 'danger' | 'info' | 'neutral'> = { gap: 'warning', contradiction: 'danger', missing_evidence: 'info', observation: 'neutral', risk: 'warning' };
const STEPS = ['queued', 'retrieving', 'dispatched', 'completed'] as const;
/** The sections that carry a value of their own (`proposed`, `strength`, `adequacy`, `proposal`). */
const VALUED: Partial<Record<FindingSection, keyof Messages['app']['evaluation']['valueLabels']>> = { classification: 'classification', root_cause: 'root_cause', capa: 'capa', recommendation: 'recommendation' };

export function EvaluationStateBadge({ state }: { state: EvaluationState }) {
  return <Badge variant={STATE_VARIANT[state]}>{useMessages().app.evaluation.states[state]}</Badge>;
}

/** Queued, finding evidence, generating, completed: where a running evaluation is. */
export function EvaluationProgress({ state }: { state: EvaluationState }) {
  const t = useMessages().app.evaluation;
  const at = STEPS.indexOf(state as (typeof STEPS)[number]);
  return (
    <div role="status" aria-label={t.progressLabel} className="grid gap-3 rounded-lg border bg-card p-5">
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
    </div>
  );
}

/** A terminal evaluation: its result, or why it has none, with `rerun` (the button, when allowed) beside the latter. */
export function EvaluationResult({ detail, caseDetail, slug, rerun }: { detail: EvaluationDetail; caseDetail: CaseDetail; slug: string; rerun?: ReactNode }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const { evaluation } = detail;
  if (evaluation.state === 'outcome_unknown') {
    return (
      <div role="alert" className="grid gap-3 rounded-lg border border-warning-border bg-warning-surface p-5 text-sm text-warning">
        <p className="font-medium">{t.outcomeUnknown}</p>
        <p>{fill(t.reserved, { amount: formatUsd(locale, detail.cost.reservedMicroUsd) })}</p>
        {rerun && <div>{rerun}</div>}
      </div>
    );
  }
  if (evaluation.state === 'failed') {
    return (
      <div role="alert" className="grid gap-3 rounded-lg border border-danger-border bg-danger-surface p-5 text-sm text-danger">
        <p className="font-medium">{t.failed}</p>
        <p>{runErrorText(m, evaluation.currentRun.errorCode)}</p>
        {rerun && <div>{rerun}</div>}
      </div>
    );
  }
  return <Completed detail={detail} caseDetail={caseDetail} slug={slug} />;
}

function Completed({ detail, caseDetail, slug }: { detail: EvaluationDetail; caseDetail: CaseDetail; slug: string }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const { evaluation, versions } = detail;
  const counts = evaluation.currentRun.counts;
  // The linked documents, by version, for the anchors of the passages and the rules' targets.
  const links = caseDetail.head.documents;
  const docs = useLinkedDocuments(slug, links.map((l) => l.documentId));
  const documentName = (versionId: string) => versionName(m, docs, links.find((l) => l.versionId === versionId));
  const passages = new Map(detail.passages.map((p) => [p.handle, p]));
  return (
    <div className="grid gap-6">
      {/* AI Act art. 50 (decision 0006): every result says what it is, always, before anything else. */}
      <p role="note" className="flex flex-wrap items-center gap-2 rounded-lg border border-info-border bg-info-surface px-4 py-3 text-sm font-medium text-info">
        <Badge variant="info">{t.aiBadge}</Badge>
        {t.aiBand}
      </p>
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
      {evaluation.contextTruncated && <FormMessage tone="info">{t.truncated}</FormMessage>}
      {counts && counts.claims > 0 && counts.downgradedClaims * 2 > counts.claims && <FormMessage tone="info">{t.mostlyDowngraded}</FormMessage>}
      <div className="divide-y rounded-lg border bg-card">
        {FINDING_SECTIONS.map((section) => (
          <Section
            key={section}
            section={section}
            detail={detail}
            render={(f) => <Finding key={f.id} finding={f} passages={passages} language={evaluation.language} documentName={documentName} docs={docs} links={links} />}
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

function Section({ section, detail, render }: { section: FindingSection; detail: EvaluationDetail; render: (finding: FindingView) => ReactNode }) {
  const t = useMessages().app.evaluation;
  const view = detail.sections.find((s) => s.section === section);
  const findings = detail.findings.filter((f) => f.section === section);
  const insufficient = view?.status === 'insufficient_evidence';
  const valued = VALUED[section];
  const id = `evaluation-section-${section}`;
  return (
    <section aria-labelledby={id} className="grid gap-3 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={id} className="text-sm font-semibold">
          {t.sections[section]}
        </h3>
        {insufficient && <Badge variant="neutral">{t.insufficient}</Badge>}
      </div>
      {/* A value stands only on verified text: an insufficient section shows none (EVL-D5). */}
      {valued && view?.value && !insufficient && (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="neutral">{t.aiBadge}</Badge>
          <span className="text-muted-foreground">{t.valueLabels[valued]}:</span>
          <span className="font-medium">{(t.values as Record<string, string>)[view.value] ?? t.none}</span>
        </p>
      )}
      {insufficient && <p className="text-sm text-muted-foreground">{t.insufficientSection}</p>}
      {findings.length > 0 ? <ul className="grid gap-4">{findings.map(render)}</ul> : !insufficient && <p className="text-sm text-muted-foreground">{t.noFindings}</p>}
    </section>
  );
}

function Finding({
  finding: f,
  passages,
  language,
  documentName,
  docs,
  links,
}: {
  finding: FindingView;
  passages: ReadonlyMap<string, CitedPassageView>;
  language: string;
  documentName: (versionId: string) => string;
  docs: Parameters<typeof versionName>[1];
  links: CaseDetail['head']['documents'];
}) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const rule = f.origin === 'rule' && f.ruleRef;
  const downgraded = f.origin === 'model' && f.support === 'insufficient_evidence';
  return (
    <li className="grid gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={f.origin === 'rule' ? 'outline' : 'neutral'}>{f.origin === 'rule' ? t.ruleBadge : t.aiBadge}</Badge>
        {/* A downgraded claim's kind and severity are the model's conclusion too: not shown. */}
        {!downgraded && (
          <>
            <Badge variant={KIND_VARIANT[f.kind]}>{t.kinds[f.kind]}</Badge>
            <span className="text-xs text-muted-foreground">{t.severities[f.severity]}</span>
          </>
        )}
      </div>
      {rule ? (
        <p>{ruleText(m, locale, { ruleId: rule.ruleId, outcome: 'failed', params: f.params ?? {}, target: rule.target }, documentName)}</p>
      ) : downgraded ? (
        // Abstention (EVL-D5): the statement is kept, never shown as a conclusion.
        <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <Badge variant="neutral">{t.insufficient}</Badge>
          {t.insufficientClaim}
        </p>
      ) : (
        <p lang={language}>{f.statement}</p>
      )}
      {!downgraded &&
        f.citations
          .filter((c) => c.verified)
          .map((c) => <Citation key={c.id} citation={c} passage={passages.get(c.passageHandle)} language={language} docs={docs} links={links} />)}
    </li>
  );
}

/** Where a passage comes from, in words: the case's field, a linked document's role, name, section and pages, or the corpus text. */
function anchorOf(m: Messages, p: CitedPassageView, docs: Parameters<typeof versionName>[1], links: CaseDetail['head']['documents']): string {
  const t = m.app.evaluation;
  if (p.kind === 'case_field') return fill(t.anchorField, { field: p.path ? pathLabel(m.app.cases, p.path) : t.none });
  if (p.kind === 'corpus' && p.corpus) {
    const state = (m.corpus.regulatory as Record<string, string>)[p.corpus.state] ?? t.none;
    return fill(t.anchorCorpus, { code: p.corpus.sourceCode, title: p.corpus.sourceTitle, edition: p.corpus.edition, state });
  }
  const link = links.find((l) => l.versionId === p.sourceId);
  const name = link ? versionName(m, docs, link) : t.anchorSop;
  const role = p.role ? m.app.cases.documents.roles[p.role] : undefined;
  const pages = p.pageLabelStart ? fill(t.anchorPages, { pages: p.pageLabelEnd && p.pageLabelEnd !== p.pageLabelStart ? `${p.pageLabelStart}–${p.pageLabelEnd}` : p.pageLabelStart }) : undefined;
  return [role, name, p.sectionPath.join(' › ') || undefined, pages].filter(Boolean).join(' · ');
}

/** A verified quote with its anchor; unfolded, the whole passage with the quote highlighted where it was found in clear (EVL-D5). */
function Citation({ citation: c, passage, language, docs, links }: { citation: CitationView; passage: CitedPassageView | undefined; language: string; docs: Parameters<typeof versionName>[1]; links: CaseDetail['head']['documents'] }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const [open, setOpen] = useState(false);
  const id = useId();
  const parts = passage && passageParts(passage.content, c.match);
  return (
    <div className="grid gap-1.5 border-l-2 border-border pl-3">
      <blockquote lang={language} className="text-sm">
        “{c.quote}”
      </blockquote>
      <p className="text-xs text-muted-foreground">
        <span className="font-mono">{fill(t.citation, { handle: c.passageHandle })}</span>
        {passage && <> · {anchorOf(m, passage, docs, links)}</>}
      </p>
      {passage?.corpus && <p className="text-xs text-muted-foreground">{fill(t.attribution, { text: passage.corpus.attribution })}</p>}
      <p className="text-xs text-muted-foreground">{t.citationNote}</p>
      {passage && (
        <>
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {open ? t.hidePassage : t.showPassage}
          </Button>
          {open && (
            <div id={id} lang={language} className="rounded-md bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">
              {parts ? (
                <>
                  {parts.before}
                  <mark className="rounded-sm bg-warning-surface px-0.5 text-foreground underline decoration-warning decoration-2 underline-offset-2">{parts.quote}</mark>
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
