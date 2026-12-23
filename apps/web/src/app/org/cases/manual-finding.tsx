import { FINDING_KINDS, FINDING_SECTIONS, FINDING_SEVERITIES, type FindingKind, type FindingSection, type FindingSeverity, type SnapshotPassageView } from '@mezq/contracts/evaluations';
import { manualFindingRequest, type ManualFindingView } from '@mezq/contracts/reviews';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { Input, NativeSelect, Textarea } from '~/components/ui/input';
import { fill, useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { isApiError } from '../../api.ts';
import { oddCharacters } from '../../forms.ts';
import { AskToLose } from '../../leave-guard.tsx';
import { LoadError } from '../../load-error.tsx';
import { useUnsaved } from '../../unsaved.ts';
import { anchorOf, Citation, KIND_VARIANT } from './evaluation-result.tsx';
import { utcInstant } from '../../format.ts';
import { addManualFinding, checkQuote, readPassages, underItsKey } from './review-data.ts';
import { reviewErrorText } from './signature-dialog.tsx';

/** A manual finding as the review lists it: «Manual», its kind and severity, the person's sentence, its verified quotes, and its retraction if it was retracted. */
export function ManualFindingItem({ finding: f, language, onRetract }: { finding: ManualFindingView; language: string; onRetract?: () => void }) {
  const m = useMessages();
  const t = m.app.review;
  const e = m.app.evaluation;
  return (
    <li className="grid gap-2 rounded-lg border bg-card px-5 py-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{t.manualBadge}</Badge>
          <span className="text-xs text-muted-foreground">{e.sections[f.section]}</span>
          <Badge variant={KIND_VARIANT[f.kind]}>{e.kinds[f.kind]}</Badge>
          <span className="text-xs text-muted-foreground">{e.severities[f.severity]}</span>
        </span>
        {onRetract && !f.retracted && (
          <Button type="button" variant="ghost" size="sm" aria-label={fill(t.retractLabel, { statement: f.statement })} onClick={onRetract}>
            {t.retract}
          </Button>
        )}
      </div>
      <p className={f.retracted ? 'text-muted-foreground line-through' : undefined}>{f.statement}</p>
      {f.citations.map((c) => (
        <Citation key={c.ordinal} citation={c} passage={c.passage} language={language} />
      ))}
      <p className="text-xs text-muted-foreground">{fill(t.writtenBy, { name: f.createdBy.displayName ?? e.none, date: utcInstant(f.createdAt) })}</p>
      {f.retracted && (
        <p className="text-xs font-medium break-words">
          {fill(t.retractedLine, { name: f.retracted.by.displayName ?? e.none, date: utcInstant(f.retracted.at) })}
          {f.retracted.reason && ` ${fill(e.reasonLine, { reason: f.retracted.reason })}`}
        </p>
      )}
    </li>
  );
}

/** A value that settles `ms` after the last change: a search or a quote checked as it is typed, not on every key. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

interface ManualContext {
  slug: string;
  caseId: string;
  evaluationId: string;
  language: string;
  /** The review takes nothing more: what was written stays, to be copied. */
  closed: boolean;
  /** What was evaluated does not match what was recorded (not_verifiable): its passage is not shown, only what was written. */
  refused: boolean;
  /** An order sent outside the query cache, with its refusals handled as a read's (access.ts). */
  guard: <T>(request: Promise<T>) => Promise<T>;
}

/**
 * «Add manual finding» (stage E5, «Interfaz»; REV-D2): section, kind, severity and the sentence, and a
 * quote of a passage of the evaluated snapshot, picked with a search over its passages and checked as
 * it is typed («Quote verified», or why not). The server checks it again when saving; a quote that
 * does not verify saves nothing. With something written, closing it asks first, as leaving the page does.
 */
export function ManualFindingDialog({ open, ctx, onClose, onAdded }: { open: boolean; ctx: ManualContext; onClose: () => void; onAdded: () => void }) {
  const m = useMessages();
  const t = m.app.review.manual;
  const [pending, setPending] = useState(false);
  const [written, setWritten] = useState(false);
  const [asking, setAsking] = useState(false);
  return (
    <Dialog busy={pending} open={open} onOpenChange={(o) => !o && (written ? setAsking(true) : onClose())}>
      <DialogContent className="max-w-2xl">
        {open && <ManualForm ctx={ctx} onClose={onClose} onAdded={onAdded} pending={pending} setPending={setPending} setWritten={setWritten} />}
        <AskToLose
          question={asking ? { title: m.app.unsaved.title, text: t.discardText, stay: m.app.unsaved.stay, leave: t.discard } : undefined}
          onStay={() => setAsking(false)}
          onLeave={() => {
            setAsking(false);
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

interface FormProps {
  ctx: ManualContext;
  onClose: () => void;
  onAdded: () => void;
  pending: boolean;
  setPending: (pending: boolean) => void;
  /** Whether there is something written that closing would lose. */
  setWritten: (written: boolean) => void;
}

function ManualForm({ ctx, onClose, onAdded, pending, setPending, setWritten }: FormProps) {
  const m = useMessages();
  const t = m.app.review.manual;
  const e = m.app.evaluation;
  const accountKey = useAccountKey();
  const [section, setSection] = useState<FindingSection>('impact');
  const [kind, setKind] = useState<FindingKind>('gap');
  const [severity, setSeverity] = useState<FindingSeverity>('medium');
  const [statement, setStatement] = useState('');
  const [search, setSearch] = useState('');
  const [passage, setPassage] = useState<SnapshotPassageView>();
  const [quote, setQuote] = useState('');
  const [errors, setErrors] = useState({ statement: false, passage: false, quote: false });
  const [failure, setFailure] = useState<unknown>();
  // What was sent, each content with its key (underItsKey).
  const sent = useRef(new Map<string, string>());
  const written = statement.trim() !== '' || quote.trim() !== '' || passage !== undefined;
  useUnsaved('decisions', written);
  useEffect(() => {
    setWritten(written);
    return () => setWritten(false);
  }, [written, setWritten]);
  const term = useSettled(search.trim(), 300);
  const typed = useSettled(quote, 400);
  const passages = useInfiniteQuery({
    queryKey: [...accountKey, 'review-passages', ctx.caseId, ctx.evaluationId, term],
    queryFn: ({ pageParam }) => readPassages(ctx.slug, ctx.caseId, { evaluationId: ctx.evaluationId, query: term || undefined, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: passage === undefined && !ctx.closed,
  });
  const check = useQuery({
    queryKey: [...accountKey, 'review-quote', ctx.caseId, ctx.evaluationId, passage?.handle, typed],
    queryFn: () => checkQuote(ctx.slug, ctx.caseId, { evaluationId: ctx.evaluationId, ref: passage?.handle as string, quote: typed }),
    enabled: passage !== undefined && typed.trim() !== '' && !ctx.closed,
    staleTime: Infinity,
  });
  const settling = quote !== typed || check.isFetching;
  const verdict = passage && quote.trim() !== '' && !settling ? check.data : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (ctx.closed) return;
    const parsed = manualFindingRequest.safeParse({
      idempotencyKey: crypto.randomUUID(),
      section,
      kind,
      severity,
      statement,
      citations: passage ? [{ evaluationId: ctx.evaluationId, ref: passage.handle, quote }] : [],
    });
    const issues = parsed.success ? [] : parsed.error.issues;
    const found = { statement: issues.some((i) => i.path[0] === 'statement'), passage: !passage, quote: Boolean(passage) && issues.some((i) => i.path[0] === 'citations') };
    setErrors(found);
    if (!parsed.success) return focusFirstInvalid(form);
    setFailure(undefined);
    setPending(true);
    try {
      await ctx.guard(addManualFinding(ctx.slug, ctx.caseId, ctx.evaluationId, underItsKey(sent.current, parsed.data)));
      onAdded();
      onClose();
    } catch (refusal) {
      setFailure(refusal);
    } finally {
      setPending(false);
    }
  }

  const items = passages.data?.pages.flatMap((p) => p.items) ?? [];
  // A refused citation in its own words (its reason), in the language shown now.
  const reason = isApiError(failure, 422) && failure.code === 'invalid_citation' ? (failure.body?.reason as string | undefined) : undefined;
  // A refusal the live check already says (the same reason) is not said twice.
  const saidAlready = reason !== undefined && verdict?.verified === false && verdict.reason === reason;
  const failureText = failure === undefined || saidAlready ? undefined : reason && reason in t.reasons ? t.reasons[reason as keyof typeof t.reasons] : reviewErrorText(m, failure);
  return (
    <Form pending={pending} onSubmit={(ev) => void submit(ev)} className="grid gap-4">
      <DialogTitle>{t.title}</DialogTitle>
      <DialogDescription>{t.text}</DialogDescription>
      {ctx.closed ? <FormMessage tone="info">{ctx.refused ? t.refused : t.closed}</FormMessage> : failureText && <FormMessage tone="error">{failureText}</FormMessage>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t.section}>
          {(control) => (
            <NativeSelect {...control} disabled={ctx.closed} value={section} onChange={(ev) => setSection(ev.target.value as FindingSection)}>
              {FINDING_SECTIONS.map((s) => (
                <option key={s} value={s}>
                  {e.sections[s]}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t.kind}>
          {(control) => (
            <NativeSelect {...control} disabled={ctx.closed} value={kind} onChange={(ev) => setKind(ev.target.value as FindingKind)}>
              {FINDING_KINDS.map((k) => (
                <option key={k} value={k}>
                  {e.kinds[k]}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t.severity}>
          {(control) => (
            <NativeSelect {...control} disabled={ctx.closed} value={severity} onChange={(ev) => setSeverity(ev.target.value as FindingSeverity)}>
              {FINDING_SEVERITIES.map((s) => (
                <option key={s} value={s}>
                  {e.severities[s]}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
      </div>
      <Field label={t.statement} hint={t.statementHint} error={errors.statement ? (oddCharacters(statement) ? m.auth.fields.characters : t.statementRequired) : undefined}>
        {(control) => <Input {...control} readOnly={ctx.closed} maxLength={400} value={statement} onChange={(ev) => setStatement(ev.target.value)} />}
      </Field>
      {passage ? (
        <section aria-label={t.chosen} className="grid gap-2">
          <p className="text-sm font-medium">{t.chosen}</p>
          <p className="text-xs text-muted-foreground">{anchorOf(m, passage)}</p>
          {!ctx.refused && (
            <div lang={passage.corpus?.language ?? ctx.language} className="max-h-48 overflow-y-auto rounded-md bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">
              {passage.content}
            </div>
          )}
          {!ctx.closed && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="justify-self-start"
              onClick={() => {
                setPassage(undefined);
                setQuote('');
                setFailure(undefined);
              }}
            >
              {t.change}
            </Button>
          )}
          <Field label={t.quote} hint={t.quoteHint} error={errors.quote ? t.quoteRequired : undefined}>
            {(control) => <Textarea {...control} readOnly={ctx.closed} lang={passage.corpus?.language ?? ctx.language} maxLength={240} value={quote} onChange={(ev) => (setQuote(ev.target.value), setFailure(undefined))} />}
          </Field>
          {/* Said as it settles, in this dialog's own words; the page's live region is outside the modal. */}
          <p role="status" className="text-sm">
            {quote.trim() === '' || ctx.closed ? '' : settling ? <span className="text-muted-foreground">{t.checking}</span> : verdict?.verified ? <span className="text-success">{t.verified}</span> : verdict ? <span className="text-danger">{t.reasons[verdict.reason]}</span> : check.error ? <span className="text-muted-foreground">{t.checkFailed}</span> : ''}
          </p>
        </section>
      ) : ctx.closed ? null : (
        <section aria-label={t.passages} className="grid gap-2" data-invalid={errors.passage ? 'true' : undefined} tabIndex={errors.passage ? -1 : undefined}>
          <Field label={t.search} hint={t.searchHint} error={errors.passage ? t.passageRequired : undefined}>
            {(control) => <Input {...control} type="search" maxLength={200} value={search} onChange={(ev) => setSearch(ev.target.value)} />}
          </Field>
          {passages.error && <LoadError text={t.loadFailed} onRetry={() => void (passages.isFetchNextPageError ? passages.fetchNextPage() : passages.refetch())} />}
          {passages.data && items.length === 0 && <p className="text-sm text-muted-foreground">{t.noPassages}</p>}
          <ul aria-label={t.passages} className="grid max-h-72 gap-2 overflow-y-auto">
            {items.map((p) => (
              <li key={p.id} className="grid gap-1 rounded-md border px-3 py-2 text-sm">
                <p className="text-xs text-muted-foreground">{anchorOf(m, p)}</p>
                <p lang={p.corpus?.language ?? ctx.language} className="line-clamp-3 break-words">
                  {p.content}
                </p>
                <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setPassage(p)}>
                  {t.use}
                </Button>
              </li>
            ))}
          </ul>
          {passages.hasNextPage && (
            <Button type="button" variant="ghost" size="sm" className="justify-self-start" disabled={passages.isFetchingNextPage} onClick={() => void passages.fetchNextPage()}>
              {t.more}
            </Button>
          )}
        </section>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" type="button" />}>{ctx.closed ? m.app.close : m.app.cancel}</DialogClose>
        {!ctx.closed && <Button type="submit">{t.submit}</Button>}
      </DialogFooter>
    </Form>
  );
}