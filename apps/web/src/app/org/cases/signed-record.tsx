import type { ReviewView, SubmissionView } from '@mezq/contracts/reviews';
import { useState } from 'react';
import { fill, useLocale, useMessages } from '~/i18n';
import { findingText } from './evaluation-result.tsx';
import { decisionsSigned, type ReviewTarget } from './review-data.ts';
import { DecisionLine, Downgraded } from './review-decision.tsx';

/**
 * What a returned submission signed, on request: the decision each target had then, whatever was
 * decided since, and the manual findings that were in it (REV-D4). A downgraded claim keeps its
 * sentence folded, as on its card (EVL-D5).
 */
export function SignedRecord({ submission: s, review, targets, documentName, language }: { submission: SubmissionView; review: ReviewView; targets: readonly ReviewTarget[]; documentName: (versionId: string) => string; language: string }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const decided = decisionsSigned(review.decisionHistory, s.submittedAt);
  const by = (instant: string) => Date.parse(instant) <= Date.parse(s.submittedAt);
  const manual = review.manualFindings.filter((f) => by(f.createdAt) && !(f.retracted && by(f.retracted.at)));
  return (
    <details className="text-sm" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="w-fit cursor-pointer rounded-sm text-link">{fill(t.signedContent, { number: s.number })}</summary>
      {open && (
        <ul className="mt-3 grid gap-4 border-l-2 border-border pl-3">
          {targets.map((x) => {
            const d = decided.get(x.key);
            const downgraded = x.kind === 'finding' && x.finding.downgraded;
            return (
              <li key={x.key} className="grid gap-1">
                {x.kind === 'proposal' ? (
                  <p>{`${e.valueLabels[x.section]}: ${(e.values as Record<string, string>)[x.aiValue] ?? x.aiValue}`}</p>
                ) : downgraded ? (
                  <Downgraded statement={x.finding.statement} language={language} />
                ) : (
                  <p lang={x.finding.origin === 'rule' ? undefined : language}>{findingText(m, locale, x.finding, documentName)}</p>
                )}
                {d && <DecisionLine decision={d} downgraded={downgraded} corrections />}
              </li>
            );
          })}
          {manual.map((f) => (
            <li key={f.id} className="grid gap-1">
              <p>{f.statement}</p>
              <p className="text-xs text-muted-foreground">{`${t.manualBadge} · ${e.sections[f.section]} · ${e.severities[f.severity]}`}</p>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
