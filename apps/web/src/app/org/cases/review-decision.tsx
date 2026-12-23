import type { CitedPassageView, FindingSeverity } from '@mezq/contracts/evaluations';
import { FINDING_SEVERITIES } from '@mezq/contracts/evaluations';
import { hasVisibleText } from '@mezq/contracts/auth';
import { decisionRequest, PROPOSAL_VALUES, type Decision, type DecisionView, type SubmissionView } from '@mezq/contracts/reviews';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { FindingContent, RecommendationConflict } from './evaluation-result.tsx';
import { utcInstant } from '../../format.ts';
import { oddCharacters } from '../../forms.ts';
import { useDraft, type DraftStore } from './drafts.ts';
import { decide, draftKey, draftOf, isUnsaved, signedIn, targetKey, targetSigned, type Draft, type ReviewTarget } from './review-data.ts';
import { reviewErrorText } from './signature-dialog.tsx';

const DECISION_VARIANT: Record<Decision, 'success' | 'neutral' | 'info'> = { accepted: 'success', rejected: 'neutral', corrected: 'info' };

/** The id of a target's card, to take the focus to it: of its evaluation (one QA review each), so a cycle's cards never repeat the current one's. */
export const cardId = (evaluationId: string, key: string) => `review-${evaluationId}-${key.replace(':', '-')}`;

export interface DecisionContext {
  slug: string;
  caseId: string;
  evaluationId: string;
  /** The decide permission the API gave (REV-D2); the server checks it again. */
  canDecide: boolean;
  passages: ReadonlyMap<string, CitedPassageView>;
  language: string;
  documentName: (versionId: string) => string;
  /** What was written on each card, by its draftKey; the page counts the unsaved ones, asks before leaving and does not sign over them. */
  drafts: DraftStore;
  /** Every decision of the review, oldest first, and its submissions: which one each was signed in. */
  history: readonly DecisionView[];
  submissions: readonly SubmissionView[];
  progress: { decided: number; total: number };
  /** Takes the focus to the first target still pending; undefined when none is. */
  goToNextPending: (() => void) | undefined;
  /** An order sent outside the query cache, with its refusals handled as a read's (access.ts). */
  guard: <T>(request: Promise<T>) => Promise<T>;
  /** After a decision is saved: reads the review again, and ends once it has. */
  onSaved: () => Promise<unknown>;
  /** After a refusal: read again whatever it says is behind. */
  onRefused: (refusal: unknown) => void;
  /** The page's one live region. */
  say: (text: string) => void;
}

/**
 * One target of the QA review (stage E5, «Interfaz»): the finding as E4 shows it, or a section
 * proposal, marked «IA» (or «Regla»), with its QA decision and, for whoever may decide, «Accept»,
 * «Reject» and «Correct» with the comment where it is required, saved on its own with the decision
 * it was started on (`expectedDecisionId`); what is written and not saved is the page's (`drafts`),
 * which asks before losing it. If another session decides meanwhile, the card says so and never sends
 * the draft over the new decision; if the review takes no more decisions, the draft stays, to be copied.
 * A downgraded finding is folded: the model's sentence only on
 * request, and only «Noted: no evidence» or «Discard». After saving, the focus stays on this card
 * wherever the order moves it. The decisions it had before stay under it, folded.
 */
export function DecisionCard({ target, current, ctx }: { target: ReviewTarget; current: DecisionView | undefined; ctx: DecisionContext }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const [editing, setEditing] = useState(false);
  // Whether its earlier decisions are unfolded.
  const [past, setPast] = useState(false);
  const [formKey, setFormKey] = useState(0);
  // «Next pending» is offered on the card just saved, besides the status block.
  const [justSaved, setJustSaved] = useState(false);
  const key = draftKey(ctx.evaluationId, target.key);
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
  // A draft keeps its form open, also when another session decided the target meanwhile or it can no longer be saved.
  const drafted = useDraft(ctx.drafts, key)?.unsaved === true;
  const showForm = drafted || (ctx.canDecide && (current === undefined || editing));
  const earlier = ctx.history.filter((d) => targetKey(d.target) === target.key && d.id !== current?.id).reverse();
  const close = () => {
    ctx.drafts.set(key, undefined);
    setEditing(false);
    setFormKey(formKey + 1);
  };

  return (
    <li ref={card} id={cardId(ctx.evaluationId, target.key)} tabIndex={-1} className="grid gap-3 rounded-lg border bg-card px-5 py-4 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
      {target.kind === 'proposal' ? (
        <div className="grid gap-2">
          <p className="flex flex-wrap items-center gap-2">
            <Badge variant="neutral">{corrected ? t.aiCorrected : e.aiBadge}</Badge>
            <span className="font-medium">{e.valueLabels[target.section]}</span>
          </p>
          <p>{fill(t.proposedValue, { value: (e.values as Record<string, string>)[target.aiValue] ?? target.aiValue })}</p>
          {/* What the decision has to settle; a rejected or corrected value no longer stands. */}
          {target.conflict && (current === undefined || current.decision === 'accepted') && <RecommendationConflict />}
          {corrected && current.correctedValue && <p className="font-medium">{fill(t.correctedTo, { value: (e.values as Record<string, string>)[current.correctedValue] ?? current.correctedValue })}</p>}
        </div>
      ) : downgraded ? (
        <Downgraded statement={target.finding.statement} language={ctx.language} />
      ) : (
        <div className="grid gap-2">
          {corrected && (
            <div className="grid gap-1">
              <p className="font-medium">{fill(t.correctedTo, { value: current.correctedStatement ?? '' })}</p>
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
        {current ? (
          <DecisionLine decision={current} downgraded={downgraded} />
        ) : (
          <p>
            <Badge variant="neutral">{t.pending}</Badge>
          </p>
        )}
        {earlier.length > 0 && (
          <details className="text-xs" onToggle={(ev) => setPast(ev.currentTarget.open)}>
            <summary className="w-fit cursor-pointer rounded-sm text-link">{fill(t.earlierDecisions, { count: earlier.length })}</summary>
            {past && (
              <ol className="mt-2 grid gap-3 border-l-2 border-border pl-3 text-sm">
                {earlier.map((d) => (
                  <li key={d.id} className="grid gap-1">
                    <DecisionLine decision={d} downgraded={downgraded} corrections signed={signedIn(d, ctx.history, ctx.submissions)} />
                  </li>
                ))}
              </ol>
            )}
          </details>
        )}
        {current && !showForm && (
          <span className="flex flex-wrap gap-2">
            {ctx.canDecide && (
              <Button type="button" variant="ghost" size="sm" onClick={() => (setEditing(true), setJustSaved(false))}>
                {t.change}
              </Button>
            )}
            {justSaved && ctx.goToNextPending && (
              <Button type="button" variant="link" size="sm" onClick={ctx.goToNextPending}>
                {t.nextPending}
              </Button>
            )}
          </span>
        )}
      </div>
      {showForm && (
        <DecisionForm
          key={formKey}
          target={target}
          current={current}
          ctx={ctx}
          onCancel={current || drafted ? close : undefined}
          onSaved={(decisionId) => {
            setJustSaved(true);
            setEditing(false);
            setFormKey(formKey + 1);
            focusOn.current = decisionId;
          }}
        />
      )}
    </li>
  );
}

/**
 * A decision in words: what, who and when, and its comment; for one no longer in force (`corrections`),
 * what it corrected to and the submissions it was signed in.
 */
export function DecisionLine({ decision: d, downgraded, corrections = false, signed = [] }: { decision: DecisionView; downgraded: boolean; corrections?: boolean; signed?: readonly number[] }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const label = downgraded ? t.downgradedDecisions[d.decision as 'accepted' | 'rejected'] : t.decisions[d.decision];
  const value = d.correctedStatement ?? (d.correctedValue && ((e.values as Record<string, string>)[d.correctedValue] ?? d.correctedValue));
  return (
    <>
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={DECISION_VARIANT[d.decision]}>{fill(t.decision, { decision: label })}</Badge>
        <span className="text-xs text-muted-foreground">{fill(t.decidedBy, { name: d.decidedBy.displayName ?? e.none, date: utcInstant(d.decidedAt) })}</span>
      </p>
      {corrections && value && (
        <p className="break-words">
          {fill(t.correctedTo, { value })}
          {d.correctedSeverity && ` · ${e.severities[d.correctedSeverity]}`}
        </p>
      )}
      {d.comment && <p className="break-words text-muted-foreground">{fill(t.commentLine, { comment: d.comment })}</p>}
      {signed.length > 0 && <p className="text-xs font-medium">{fill(t.signedIn, { numbers: signed.join(', ') })}</p>}
    </>
  );
}

/** A claim the model did not stand on verified text (EVL-D5): folded, its sentence only on request. */
export function Downgraded({ statement, language }: { statement: string | null; language: string }) {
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

type Errors = { comment?: string; statement?: string; value?: string };

function DecisionForm({ target, current, ctx, onCancel, onSaved }: { target: ReviewTarget; current: DecisionView | undefined; ctx: DecisionContext; onCancel?: () => void; onSaved: (decisionId: string) => void }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const key = draftKey(ctx.evaluationId, target.key);
  const downgraded = target.kind === 'finding' && target.finding.downgraded;
  const options: Decision[] = downgraded ? ['accepted', 'rejected'] : ['accepted', 'rejected', 'corrected'];
  // The page's draft of this target, or a new one on the decision the card shows now.
  const kept = useDraft(ctx.drafts, key);
  // Once a submission was signed with a decision of this target, changing it says why, whatever is decided.
  const signed = targetSigned(target.key, ctx.history, ctx.submissions);
  const draft = kept && (kept.unsaved || kept.base === (current?.id ?? null)) ? kept : draftOf(current, signed);
  const setDraft = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch };
    ctx.drafts.set(key, { ...next, unsaved: isUnsaved(next, current, signed) });
  };
  const [errors, setErrors] = useState<Errors>({});
  // With the draft and not of this form: folding it and unfolding it while it is saved unlocks nothing.
  const pending = draft.saving === true;
  const name = useId();
  // The review takes no more decisions: what was written stays, to be copied.
  const closed = !ctx.canDecide;
  // Another session decided this target since the draft began: it is never sent over that decision.
  const conflict = !pending && !closed && (current?.id ?? null) !== draft.base;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const { decision, comment, statement, severity, value } = draft;
    if (!decision || conflict || closed || pending) return;
    const corrected = decision === 'corrected';
    const body = {
      target: target.ref,
      expectedDecisionId: draft.base,
      decision,
      ...(comment.trim() ? { comment } : {}),
      ...(corrected && target.kind === 'finding' ? { correctedStatement: statement, ...(severity ? { correctedSeverity: severity } : {}) } : {}),
      ...(corrected && target.kind === 'proposal' ? { correctedValue: value } : {}),
    };
    // The contract's own checks, before asking: each issue names the refusal it stands for (REV-D2).
    const parsed = decisionRequest.safeParse(body);
    const issues = parsed.success ? [] : parsed.error.issues;
    const sameValue = corrected && target.kind === 'proposal' && value === target.aiValue;
    // A finding of the model corrected to its own words and severity (a rule's text is the catalog's).
    const sameFinding =
      corrected && target.kind === 'finding' && target.finding.statement !== null && target.finding.statement.normalize('NFC').trim() === statement.normalize('NFC').trim() && (severity === '' || severity === target.finding.severity);
    const why = signed && !hasVisibleText(comment);
    const failed = (field: string) => issues.some((i) => i.path[0] === field);
    // A text that is there and is refused says what is wrong with it, not that it is missing.
    const said = (text: string, missing: string) => (oddCharacters(text) ? m.auth.fields.characters : missing);
    setErrors({
      ...(failed('comment') || why ? { comment: said(comment, signed ? t.commentRequiredSigned : t.commentRequired) } : {}),
      ...(failed('correctedStatement') ? { statement: said(statement, t.correctedStatementRequired) } : sameFinding ? { statement: t.correctedNothing } : {}),
      ...(sameValue || failed('correctedValue') ? { value: t.correctedValueRequired } : {}),
    });
    if (!parsed.success || sameValue || sameFinding || why) return focusFirstInvalid(form);
    // From here on, in the page's store only: this form may be folded away before the answer comes.
    setDraft({ failure: undefined, saving: true });
    try {
      const saved = await ctx.guard(decide(ctx.slug, ctx.caseId, ctx.evaluationId, parsed.data));
      ctx.say(fill(t.saved, { decided: ctx.progress.decided + (current ? 0 : 1), total: ctx.progress.total }));
      // Locked until the saved decision is back: the card never offers an empty form in between.
      await ctx.onSaved();
      ctx.drafts.set(key, undefined);
      onSaved(saved.decisionId);
    } catch (refusal) {
      setDraft({ failure: refusal, saving: false });
      // A decision taken meanwhile elsewhere: the card shows it once read again, with the conflict.
      ctx.onRefused(refusal);
    }
  }

  const values = target.kind === 'proposal' ? PROPOSAL_VALUES[target.section].filter((v) => v !== target.aiValue) : [];
  return (
    <Form pending={pending} onSubmit={(ev) => void submit(ev)} className="grid gap-3">
      {(conflict || closed) && (
        <div className="grid gap-2">
          {closed ? (
            <FormMessage tone="info" live={false}>
              {t.closedDraft}
            </FormMessage>
          ) : (
            <FormMessage tone="error">{t.conflict}</FormMessage>
          )}
          {onCancel && (
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={onCancel}>
              {t.discardDraft}
            </Button>
          )}
        </div>
      )}
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t.decisionLegend}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {options.map((o) => (
            <label key={o} className="flex items-center gap-2">
              <input type="radio" disabled={closed} name={name} value={o} checked={draft.decision === o} onChange={() => setDraft({ decision: o })} className="size-4 accent-primary" />
              {downgraded ? t.downgradedOptions[o as 'accepted' | 'rejected'] : t.options[o]}
            </label>
          ))}
        </div>
      </fieldset>
      {draft.decision === 'corrected' && target.kind === 'finding' && (
        <div className="grid gap-3 sm:grid-cols-[1fr_16rem]">
          <Field label={t.correctedStatement} hint={t.correctedStatementHint} error={errors.statement}>
            {(control) => <Input {...control} readOnly={closed} maxLength={400} value={draft.statement} onChange={(ev) => setDraft({ statement: ev.target.value })} />}
          </Field>
          <Field label={t.correctedSeverity}>
            {(control) => (
              <NativeSelect {...control} disabled={closed} value={draft.severity} onChange={(ev) => setDraft({ severity: ev.target.value as FindingSeverity | '' })}>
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
      {draft.decision === 'corrected' && target.kind === 'proposal' && (
        <Field label={t.correctedValue} error={errors.value}>
          {(control) => (
            <NativeSelect {...control} disabled={closed} value={draft.value} onChange={(ev) => setDraft({ value: ev.target.value })}>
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
      {draft.decision && (
        <Field label={t.comment} hint={signed ? t.commentHintSigned : t.commentHint} error={errors.comment}>
          {(control) => <Input {...control} readOnly={closed} maxLength={500} value={draft.comment} onChange={(ev) => setDraft({ comment: ev.target.value })} />}
        </Field>
      )}
      {draft.failure !== undefined && !conflict && !closed && <FormMessage tone="error">{reviewErrorText(m, draft.failure)}</FormMessage>}
      <div className="flex flex-wrap gap-2">
        {!closed && (
          <Button type="submit" size="sm" disabled={!draft.decision || conflict}>
            {pending ? t.saving : t.save}
          </Button>
        )}
        {onCancel && !conflict && !closed && (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t.cancel}
          </Button>
        )}
      </div>
    </Form>
  );
}