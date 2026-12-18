import type { CitedPassageView, FindingSeverity } from '@mezq/contracts/evaluations';
import { FINDING_SEVERITIES } from '@mezq/contracts/evaluations';
import { decisionRequest, PROPOSAL_VALUES, type Decision, type DecisionView } from '@mezq/contracts/reviews';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useLocale, useMessages } from '~/i18n';
import { formatDateTime } from '../../format.ts';
import { FindingContent } from './evaluation-result.tsx';
import { decide, type ReviewTarget } from './review-data.ts';
import { reviewErrorText } from './signature-dialog.tsx';

const DECISION_VARIANT: Record<Decision, 'success' | 'neutral' | 'info'> = { accepted: 'success', rejected: 'neutral', corrected: 'info' };

export interface DecisionContext {
  slug: string;
  caseId: string;
  evaluationId: string;
  /** The decide permission the API gave (REV-D2); the server checks it again. */
  canDecide: boolean;
  passages: ReadonlyMap<string, CitedPassageView>;
  language: string;
  documentName: (versionId: string) => string;
  /** After a decision is saved: read the review again. */
  onSaved: () => void;
  /** The page's one live region. */
  say: (text: string) => void;
}

/**
 * One target of the QA review (stage E5, «Interfaz»): the finding as E4 shows it, or a section
 * proposal, marked «IA» (or «Regla»), with its QA decision and, for whoever may decide, «Accept»,
 * «Reject» and «Correct» with the comment where it is required, saved on its own with the decision
 * it replaces (`expectedDecisionId`), so the 15-minute inactivity never loses more than one card.
 * A downgraded finding is folded: the model's sentence only on request, and only «Noted: no
 * evidence» or «Discard». After saving, the focus stays on this card wherever the order moves it.
 */
export function DecisionCard({ target, current, ctx }: { target: ReviewTarget; current: DecisionView | undefined; ctx: DecisionContext }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  // After saving, the focus comes back to this card once it shows the saved decision.
  const focusOn = useRef<string>(undefined);
  const card = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focusOn.current !== undefined && current?.id === focusOn.current) {
      card.current?.focus();
      focusOn.current = undefined;
    }
  });
  const downgraded = target.kind === 'finding' && target.finding.downgraded;
  const corrected = current?.decision === 'corrected';
  const decisionLabel = (d: Decision) => (downgraded ? t.downgradedDecisions[d as 'accepted' | 'rejected'] : t.decisions[d]);
  const showForm = ctx.canDecide && (current === undefined || editing);

  return (
    <li ref={card} tabIndex={-1} className="grid gap-3 rounded-lg border bg-card px-5 py-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {target.kind === 'proposal' ? (
        <div className="grid gap-2">
          <p className="flex flex-wrap items-center gap-2">
            <Badge variant="neutral">{corrected ? t.aiCorrected : e.aiBadge}</Badge>
            <span className="font-medium">{e.valueLabels[target.section]}</span>
          </p>
          <p>{fill(t.proposedValue, { value: (e.values as Record<string, string>)[target.aiValue] ?? target.aiValue })}</p>
          {corrected && current.correctedValue && <p className="font-medium">{fill(t.correctedTo, { value: (e.values as Record<string, string>)[current.correctedValue] ?? current.correctedValue })}</p>}
        </div>
      ) : downgraded ? (
        <Downgraded statement={target.finding.statement} language={ctx.language} />
      ) : (
        <div className="grid gap-2">
          {corrected && (
            <div className="grid gap-1">
              <p className="font-medium">{current.correctedStatement}</p>
              {current.correctedSeverity && <p className="text-xs text-muted-foreground">{e.severities[current.correctedSeverity]}</p>}
              <p className="mt-1 text-xs text-muted-foreground">{t.original}</p>
            </div>
          )}
          <FindingContent
            finding={target.finding}
            passages={ctx.passages}
            language={ctx.language}
            documentName={ctx.documentName}
            marks={corrected ? <Badge variant="neutral">{target.finding.origin === 'rule' ? `${e.ruleBadge} · ${t.decisions.corrected}` : t.aiCorrected}</Badge> : undefined}
          />
        </div>
      )}
      <div className="grid gap-1 border-t pt-3">
        <p className="flex flex-wrap items-center gap-2">
          {current ? <Badge variant={DECISION_VARIANT[current.decision]}>{fill(t.decision, { decision: decisionLabel(current.decision) })}</Badge> : <Badge variant="neutral">{t.pending}</Badge>}
          {current && <span className="text-xs text-muted-foreground">{fill(t.decidedBy, { name: current.decidedBy.displayName ?? e.none, date: formatDateTime(locale, current.decidedAt) })}</span>}
        </p>
        {current?.comment && <p className="break-words text-muted-foreground">{fill(t.commentLine, { comment: current.comment })}</p>}
        {ctx.canDecide && current && !editing && (
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => setEditing(true)}>
            {t.change}
          </Button>
        )}
      </div>
      {showForm && (
        <DecisionForm
          target={target}
          current={current}
          ctx={ctx}
          onCancel={current ? () => setEditing(false) : undefined}
          onSaved={(decisionId) => {
            setEditing(false);
            focusOn.current = decisionId;
            ctx.say(t.saved);
            ctx.onSaved();
          }}
        />
      )}
    </li>
  );
}

/** A claim the model did not stand on verified text (EVL-D5): folded, its sentence only on request. */
function Downgraded({ statement, language }: { statement: string | null; language: string }) {
  const m = useMessages();
  const t = m.app.review;
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="grid gap-2">
      <span className="flex flex-wrap items-center gap-2">
        <Badge variant="neutral">{m.app.evaluation.aiBadge}</Badge>
        <Badge variant="neutral">{m.app.evaluation.insufficient}</Badge>
      </span>
      <p className="text-muted-foreground">{t.downgradedClaim}</p>
      {statement && (
        <>
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {open ? t.hideStatement : t.showStatement}
          </Button>
          {open && (
            <p id={id} lang={language} className="rounded-md bg-muted px-3 py-2">
              {statement}
            </p>
          )}
        </>
      )}
    </div>
  );
}

type Errors = { comment?: boolean; statement?: boolean; value?: boolean };

function DecisionForm({ target, current, ctx, onCancel, onSaved }: { target: ReviewTarget; current: DecisionView | undefined; ctx: DecisionContext; onCancel?: () => void; onSaved: (decisionId: string) => void }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const downgraded = target.kind === 'finding' && target.finding.downgraded;
  const options: Decision[] = downgraded ? ['accepted', 'rejected'] : ['accepted', 'rejected', 'corrected'];
  const [decision, setDecision] = useState<Decision | undefined>(current?.decision);
  const [comment, setComment] = useState(current?.comment ?? '');
  const [statement, setStatement] = useState(current?.correctedStatement ?? '');
  const [severity, setSeverity] = useState<FindingSeverity | ''>(current?.correctedSeverity ?? '');
  const [value, setValue] = useState(current?.correctedValue ?? '');
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<unknown>();
  const [pending, setPending] = useState(false);
  const name = useId();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!decision) return;
    const corrected = decision === 'corrected';
    const body = {
      target: target.ref,
      expectedDecisionId: current?.id ?? null,
      decision,
      ...(comment.trim() ? { comment } : {}),
      ...(corrected && target.kind === 'finding' ? { correctedStatement: statement, ...(severity ? { correctedSeverity: severity } : {}) } : {}),
      ...(corrected && target.kind === 'proposal' ? { correctedValue: value } : {}),
    };
    // The contract's own checks, before asking: each issue names the refusal it stands for (REV-D2).
    const parsed = decisionRequest.safeParse(body);
    const issues = parsed.success ? [] : parsed.error.issues;
    const sameValue = corrected && target.kind === 'proposal' && value === target.aiValue;
    const found: Errors = {
      comment: issues.some((i) => i.path[0] === 'comment'),
      statement: issues.some((i) => i.path[0] === 'correctedStatement'),
      value: sameValue || issues.some((i) => i.path[0] === 'correctedValue'),
    };
    setErrors(found);
    if (!parsed.success || sameValue) return focusFirstInvalid(form);
    setFailure(undefined);
    setPending(true);
    try {
      const saved = await decide(ctx.slug, ctx.caseId, ctx.evaluationId, parsed.data);
      onSaved(saved.decisionId);
    } catch (refusal) {
      setFailure(refusal);
      // A decision taken meanwhile elsewhere: the card shows it once read again.
      ctx.onSaved();
    } finally {
      setPending(false);
    }
  }

  const values = target.kind === 'proposal' ? PROPOSAL_VALUES[target.section].filter((v) => v !== target.aiValue) : [];
  return (
    <form noValidate onSubmit={(ev) => void submit(ev)} className="grid gap-3">
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t.decisionLegend}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {options.map((o) => (
            <label key={o} className="flex items-center gap-2">
              <input type="radio" name={name} value={o} checked={decision === o} onChange={() => setDecision(o)} className="size-4 accent-primary" />
              {downgraded ? t.downgradedOptions[o as 'accepted' | 'rejected'] : t.options[o]}
            </label>
          ))}
        </div>
      </fieldset>
      {decision === 'corrected' && target.kind === 'finding' && (
        <div className="grid gap-3 sm:grid-cols-[1fr_16rem]">
          <Field label={t.correctedStatement} hint={t.correctedStatementHint} error={errors.statement ? t.correctedStatementRequired : undefined}>
            {(control) => <Input {...control} maxLength={400} value={statement} onChange={(ev) => setStatement(ev.target.value)} />}
          </Field>
          <Field label={t.correctedSeverity}>
            {(control) => (
              <NativeSelect {...control} value={severity} onChange={(ev) => setSeverity(ev.target.value as FindingSeverity | '')}>
                <option value="">{t.sameSeverity}</option>
                {FINDING_SEVERITIES.map((s) => (
                  <option key={s} value={s}>
                    {e.severities[s]}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
        </div>
      )}
      {decision === 'corrected' && target.kind === 'proposal' && (
        <Field label={t.correctedValue} error={errors.value ? t.correctedValueRequired : undefined}>
          {(control) => (
            <NativeSelect {...control} value={value} onChange={(ev) => setValue(ev.target.value)}>
              <option value="">{t.choose}</option>
              {values.map((v) => (
                <option key={v} value={v}>
                  {(e.values as Record<string, string>)[v] ?? v}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
      )}
      {decision && (
        <Field label={t.comment} hint={t.commentHint} error={errors.comment ? t.commentRequired : undefined}>
          {(control) => <Input {...control} maxLength={500} value={comment} onChange={(ev) => setComment(ev.target.value)} />}
        </Field>
      )}
      {failure !== undefined && <FormMessage tone="error">{reviewErrorText(m, failure)}</FormMessage>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={!decision || pending}>
          {pending ? t.saving : t.save}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t.cancel}
          </Button>
        )}
      </div>
    </form>
  );
}