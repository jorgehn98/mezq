import { PROPOSAL_SECTIONS } from '@mezq/contracts/reviews';
import { Field } from '~/components/field';
import { Button } from '~/components/ui/button';
import { Textarea } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { useDraft, type DraftStore } from './drafts.ts';
import { draftKey } from './review-data.ts';

/**
 * What was being written on a QA review whose result is refused (not_verifiable): the reviewer's own
 * words, read only, to be copied, and nothing of the evaluation or its review: no finding, decision
 * or progress. A proposal is named by its section; a finding, only as one.
 */
export function WrittenDrafts({ evaluationId, keys, drafts, discard, onDiscard }: { evaluationId: string; keys: readonly string[]; drafts: DraftStore; discard: string; onDiscard: () => void }) {
  const t = useMessages().app.review.written;
  return (
    <section aria-labelledby="review-written" className="grid gap-3">
      <div>
        <h3 id="review-written" className="text-sm font-semibold">
          {t.title}
        </h3>
        <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.text}</p>
      </div>
      <ul className="grid gap-3">
        {keys.map((key) => (
          <Written key={key} evaluationId={evaluationId} of={key} drafts={drafts} />
        ))}
      </ul>
      <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={onDiscard}>
        {discard}
      </Button>
    </section>
  );
}

function Written({ evaluationId, of, drafts }: { evaluationId: string; of: string; drafts: DraftStore }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const draft = useDraft(drafts, of);
  if (!draft) return null;
  const section = PROPOSAL_SECTIONS.find((s) => of === draftKey(evaluationId, `proposal:${s}`));
  const corrected = draft.decision === 'corrected';
  const value = corrected && draft.value ? ((e.values as Record<string, string>)[draft.value] ?? draft.value) : undefined;
  return (
    <li className="grid gap-3 rounded-lg border bg-card px-5 py-4 text-sm">
      <p className="font-medium">{section ? fill(t.written.proposal, { section: e.valueLabels[section] }) : t.written.finding}</p>
      {draft.decision && <p>{fill(t.written.chosen, { option: t.options[draft.decision] })}</p>}
      {value && <p>{`${t.correctedValue}: ${value}`}</p>}
      {corrected && draft.severity && <p>{`${t.correctedSeverity}: ${e.severities[draft.severity]}`}</p>}
      {corrected && draft.statement && <Field label={t.correctedStatement}>{(control) => <Textarea {...control} readOnly value={draft.statement} />}</Field>}
      {draft.comment && <Field label={t.comment}>{(control) => <Textarea {...control} readOnly value={draft.comment} />}</Field>}
    </li>
  );
}
