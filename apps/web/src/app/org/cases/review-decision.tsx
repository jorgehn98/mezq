import type { CitedPassageView, FindingSeverity } from '@mezq/contracts/evaluations';
import { FINDING_SEVERITIES } from '@mezq/contracts/evaluations';
import { decisionRequest, PROPOSAL_VALUES, type Decision, type DecisionView } from '@mezq/contracts/reviews';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { FindingContent } from './evaluation-result.tsx';
import { decide, draftKey, utcInstant, type ReviewTarget } from './review-data.ts';
import { reviewErrorText } from './signature-dialog.tsx';

const DECISION_VARIANT: Record<Decision, 'success' | 'neutral' | 'info'> = { accepted: 'success', rejected: 'neutral', corrected: 'info' };

/** The id of a target's card, to take the focus to it: of its evaluation (one QA review each), so a cycle's cards never repeat the current one's. */
export const cardId = (evaluationId: string, key: string) => `review-${evaluationId}-${key.replace(':', '-')}`;

/**
 * What the reviewer is writing on a card and has not saved: kept by the page, so folding a group or
 * a card leaving the list loses nothing; with the decision it was started on (`base`), the one it
 * replaces, never whatever the card shows when it is sent.
 */
export type Draft = { base: string | null; decision: Decision | undefined; comment: string; statement: string; severity: FindingSeverity | ''; value: string; failure?: unknown };

export interface DecisionContext {
  slug: string;
  caseId: string;
  evaluationId: string;
  /** The decide permission the API gave (REV-D2); the server checks it again. */
  canDecide: boolean;
  passages: ReadonlyMap<string, CitedPassageView>;
  language: string;
  documentName: (versionId: string) => string;
  /** The drafts of the page's cards, by evaluation and target (draftKey). */
  drafts: Map<string, Draft>;
  progress: { decided: number; total: number };
  /** Takes the focus to the first target still pending; undefined when none is. */
  goToNextPending: (() => void) | undefined;
  /** An order sent outside the query cache, with its refusals handled as a read's (access.ts). */
  guard: <T>(request: Promise<T>) => Promise<T>;
  /** After a decision is saved: read the review again. */
  onSaved: () => void;
  /** The page's one live region. */
  say: (text: string) => void;
}

/**
 * One target of the QA review (stage E5, «Interfaz»): the finding as E4 shows it, or a section
 * proposal, marked «IA» (or «Regla»), with its QA decision and, for whoever may decide, «Accept»,
 * «Reject» and «Correct» with the comment where it is required, saved on its own with the decision
 * it was started on (`expectedDecisionId`), so the 15-minute inactivity never loses more than one
 * card. If another session decides meanwhile, the card says so and never sends the draft over the
 * new decision. A downgraded finding is folded: the model's sentence only on request, and only «Noted:
 * no evidence» or «Discard». After saving, the focus stays on this card wherever the order moves it.
 */
export function DecisionCard({ target, current, ctx }: { target: ReviewTarget; current: DecisionView | undefined; ctx: DecisionContext }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  const [editing, setEditing] = useState(false);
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
  const decisionLabel = (d: Decision) => (downgraded ? t.downgradedDecisions[d as 'accepted' | 'rejected'] : t.decisions[d]);
  // A draft keeps its form open, also when another session decided the target meanwhile.
  const showForm = ctx.canDecide && (current === undefined || editing || ctx.drafts.has(key));
  const close = () => {
    ctx.drafts.delete(key);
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
        <p className="flex flex-wrap items-center gap-2">
          {current ? <Badge variant={DECISION_VARIANT[current.decision]}>{fill(t.decision, { decision: decisionLabel(current.decision) })}</Badge> : <Badge variant="neutral">{t.pending}</Badge>}
          {current && <span className="text-xs text-muted-foreground">{fill(t.decidedBy, { name: current.decidedBy.displayName ?? e.none, date: utcInstant(current.decidedAt) })}</span>}
        </p>
        {current?.comment && <p className="break-words text-muted-foreground">{fill(t.commentLine, { comment: current.comment })}</p>}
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
          onCancel={current ? close : undefined}
          onSaved={(decisionId) => {
            ctx.drafts.delete(key);
            setJustSaved(true);
            setEditing(false);
            setFormKey(formKey + 1);
            focusOn.current = decisionId;
            ctx.say(fill(t.saved, { decided: ctx.progress.decided + (current ? 0 : 1), total: ctx.progress.total }));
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
  const key = draftKey(ctx.evaluationId, target.key);
  const downgraded = target.kind === 'finding' && target.finding.downgraded;
  const options: Decision[] = downgraded ? ['accepted', 'rejected'] : ['accepted', 'rejected', 'corrected'];
  // The draft this form left, or a new one on the decision the card shows now.
  const [draft, setDraftState] = useState<Draft>(
    () =>
      ctx.drafts.get(key) ?? {
        base: current?.id ?? null,
        decision: current?.decision,
        comment: current?.comment ?? '',
        statement: current?.correctedStatement ?? '',
        severity: current?.correctedSeverity ?? '',
        value: current?.correctedValue ?? '',
      },
  );
  const setDraft = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch };
    ctx.drafts.set(key, next);
    setDraftState(next);
  };
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState(false);
  const name = useId();
  // Another session decided this target since the draft began: it is never sent over that decision.
  const conflict = (current?.id ?? null) !== draft.base;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const { decision, comment, statement, severity, value } = draft;
    if (!decision || conflict) return;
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
    const found: Errors = {
      comment: issues.some((i) => i.path[0] === 'comment'),
      statement: issues.some((i) => i.path[0] === 'correctedStatement'),
      value: sameValue || issues.some((i) => i.path[0] === 'correctedValue'),
    };
    setErrors(found);
    if (!parsed.success || sameValue) return focusFirstInvalid(form);
    setDraft({ failure: undefined });
    setPending(true);
    try {
      const saved = await ctx.guard(decide(ctx.slug, ctx.caseId, ctx.evaluationId, parsed.data));
      onSaved(saved.decisionId);
    } catch (refusal) {
      setDraft({ failure: refusal });
      // A decision taken meanwhile elsewhere: the card shows it once read again, with the conflict.
      ctx.onSaved();
    } finally {
      setPending(false);
    }
  }

  const values = target.kind === 'proposal' ? PROPOSAL_VALUES[target.section].filter((v) => v !== target.aiValue) : [];
  return (
    <form noValidate onSubmit={(ev) => void submit(ev)} className="grid gap-3">
      {conflict && (
        <div className="grid gap-2">
          <FormMessage tone="error">{t.conflict}</FormMessage>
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
              <input type="radio" name={name} value={o} checked={draft.decision === o} onChange={() => setDraft({ decision: o })} className="size-4 accent-primary" />
              {downgraded ? t.downgradedOptions[o as 'accepted' | 'rejected'] : t.options[o]}
            </label>
          ))}
        </div>
      </fieldset>
      {draft.decision === 'corrected' && target.kind === 'finding' && (
        <div className="grid gap-3 sm:grid-cols-[1fr_16rem]">
          <Field label={t.correctedStatement} hint={t.correctedStatementHint} error={errors.statement ? t.correctedStatementRequired : undefined}>
            {(control) => <Input {...control} maxLength={400} value={draft.statement} onChange={(ev) => setDraft({ statement: ev.target.value })} />}
          </Field>
          <Field label={t.correctedSeverity}>
            {(control) => (
              <NativeSelect {...control} value={draft.severity} onChange={(ev) => setDraft({ severity: ev.target.value as FindingSeverity | '' })}>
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
        <Field label={t.correctedValue} error={errors.value ? t.correctedValueRequired : undefined}>
          {(control) => (
            <NativeSelect {...control} value={draft.value} onChange={(ev) => setDraft({ value: ev.target.value })}>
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
        <Field label={t.comment} hint={t.commentHint} error={errors.comment ? t.commentRequired : undefined}>
          {(control) => <Input {...control} maxLength={500} value={draft.comment} onChange={(ev) => setDraft({ comment: ev.target.value })} />}
        </Field>
      )}
      {draft.failure !== undefined && !conflict && <FormMessage tone="error">{reviewErrorText(m, draft.failure)}</FormMessage>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={!draft.decision || pending || conflict}>
          {pending ? t.saving : t.save}
        </Button>
        {onCancel && !conflict && (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t.cancel}
          </Button>
        )}
      </div>
    </form>
  );
}