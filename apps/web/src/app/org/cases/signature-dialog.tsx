import { MEANING_OF_SIGNATURE, type SignatureKind } from '@mezq/contracts/reviews';
import { SIGNATURE_DECLARATION_VERSION, SIGNATURE_MEANING_VERSION, signatureDeclaration, signatureMeaning, signatureMeaningText } from '@mezq/contracts/signatures';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Button } from '~/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { Input } from '~/components/ui/input';
import { fill, LOCALE_NAMES, useLocale, useMessages, type Messages } from '~/i18n';
import { useAccount } from '../../account.ts';
import { isApiError } from '../../api.ts';
import { errorText } from '../../errors.ts';
import { SESSION_KEY } from '../../session.ts';
import { TotpField } from '../../auth/totp-field.tsx';
import { isNotVerifiable, isOutdated, signReview } from './review-data.ts';

export interface SignatureTarget {
  slug: string;
  caseId: string;
  evaluationId: string;
  kind: SignatureKind;
  reference: string;
  revisionNumber: number;
  /** The record the signature signs, as the tab read it (REV-D3 step 1 compares it). */
  recordSha256: string;
}

/** A refused signature in words: generic for the secrets (never which one, a code used a moment ago included), the record that changed, else the refusal's. */
function signErrorText(m: Messages, refusal: unknown, kind: SignatureKind): string {
  const s = m.app.review.sign;
  if (isApiError(refusal, 401)) return s.invalidCredentials;
  if (isApiError(refusal, 409) && refusal.code === 'stale') return s.stale;
  return reviewErrorText(m, refusal, kind === 'approval');
}

/** A refusal of a review command in words: the review's own text, else the API's. `sent`: the review is signed and waits for its approver, so evaluating again is no way out of one that does not verify. */
export function reviewErrorText(m: Messages, error: unknown, sent = false): string {
  const own = m.app.review.refusals as Record<string, string>;
  if (sent && isNotVerifiable(error)) return m.app.review.notVerifiable.signed;
  return (isApiError(error) && own[error.code]) || errorText(m, error);
}

/**
 * The signature dialog (stage E5, «Interfaz»), the same for the reviewer's submission and the
 * approver's approval: the case and revision, the record's hash, the meaning's literal text and the
 * declaration from the shared catalog (@mezq/contracts/signatures, DESIGN.md §12) in the language of
 * the account, which is the one the server stores (REV-D6); they are the dialog's accessible
 * description. Then password and TOTP. The secrets live only in this form's state: never in a query
 * cache (no useMutation, whose cache keeps its variables), a URL or a log; they are cleared before
 * the answer, and the form unmounts with the dialog. A refusal never says which secret was wrong.
 * `guard` handles a lost access (access.ts); a 401 here is the secrets' refusal, so the session is
 * read again in case it ended (the fifth wrong secret locks the account).
 */
export function SignatureDialog({ target, ...props }: { target: SignatureTarget | undefined } & Omit<FormProps, 'target' | 'pending' | 'setPending'>) {
  // A signature on its way is neither taken back nor hidden: the dialog stays until it is answered.
  const [pending, setPending] = useState(false);
  return (
    <Dialog busy={pending} open={target !== undefined} onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="max-w-xl">{target && <SignatureForm target={target} pending={pending} setPending={setPending} {...props} />}</DialogContent>
    </Dialog>
  );
}

interface FormProps {
  target: SignatureTarget;
  guard: <T>(request: Promise<T>) => Promise<T>;
  onClose: () => void;
  onSigned: () => void;
  /** A refusal: the page reads again what it may no longer be showing right. */
  onRefused: (refusal: unknown) => void;
  pending: boolean;
  setPending: (pending: boolean) => void;
}

function SignatureForm({ target, guard, onClose, onSigned, onRefused, pending, setPending }: FormProps) {
  const m = useMessages();
  const t = m.app.review;
  const s = t.sign;
  const account = useAccount();
  const shown = useLocale();
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [invalid, setInvalid] = useState({ password: false, code: false });
  // The last refusal, said in the language shown now.
  const [error, setError] = useState<unknown>();
  // What this dialog shows is no longer what would be signed: it signs nothing more, and is closed to see the review as it is.
  const outdated = isOutdated(error) || (isApiError(error, 409) && error.code === 'meaning_changed');
  const passwordRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Once the refusal is drawn, the focus goes to where to go on, or to the way out.
  useEffect(() => {
    if (error === undefined || pending) return;
    (outdated ? closeRef.current : passwordRef.current?.querySelector('input'))?.focus();
  }, [error, pending, outdated]);
  // The meaning as the server will store it: the account's language, the current versions (REV-D6).
  const meaningCode = MEANING_OF_SIGNATURE[target.kind];
  const meaningVersion = SIGNATURE_MEANING_VERSION[meaningCode];
  const locale = account.locale;
  const meaning = signatureMeaning(meaningCode, meaningVersion)[locale];
  const text = signatureMeaningText(meaningCode, meaningVersion, locale, { ref: target.reference, n: target.revisionNumber });
  const declaration = signatureDeclaration(SIGNATURE_DECLARATION_VERSION, locale);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const wrong = { password: password === '', code: !/^\d{6}$/.test(code) };
    setInvalid(wrong);
    if (wrong.password || wrong.code) return focusFirstInvalid(form);
    const secrets = { password, code };
    // Cleared at once: whatever the answer, the form never holds them again.
    setPassword('');
    setCode('');
    setError(undefined);
    setPending(true);
    try {
      await guard(
        signReview(target.slug, target.caseId, target.evaluationId, target.kind, {
          expectedRecordSha256: target.recordSha256,
          meaningCode,
          meaningVersion,
          meaningLocale: locale,
          declarationVersion: SIGNATURE_DECLARATION_VERSION,
          ...secrets,
        }),
      );
      setPending(false);
      onSigned();
      onClose();
    } catch (refusal) {
      // The secrets' 401 may have ended the session, and a changed meaning may be the account's language: read it again.
      if (isApiError(refusal, 401) || (isApiError(refusal, 409) && refusal.code === 'meaning_changed')) void queryClient.invalidateQueries({ queryKey: SESSION_KEY });
      setError(refusal);
      setPending(false);
      onRefused(refusal);
    }
  }

  return (
    <Form pending={pending} onSubmit={(e) => void submit(e)} className="grid gap-4">
      <DialogTitle>{fill(target.kind === 'review' ? s.reviewTitle : s.approvalTitle, { reference: target.reference })}</DialogTitle>
      {error !== undefined && <FormMessage tone="error">{signErrorText(m, error, target.kind)}</FormMessage>}
      {/* What is signed is the dialog's accessible description: read out when it opens. */}
      <DialogDescription render={<div />} className="grid gap-4">
        <span>{s.text}</span>
        <span className="grid gap-3 rounded-md border bg-muted px-3 py-2 text-sm text-foreground sm:grid-cols-2">
          <span className="grid">
            <span className="text-xs text-muted-foreground">{s.case}</span>
            <span className="text-xs leading-6">
              <span className="font-mono">{target.reference}</span> · {fill(s.revision, { number: target.revisionNumber })}
            </span>
          </span>
          <span className="grid">
            <span className="text-xs text-muted-foreground">{s.record}</span>
            <span className="font-mono text-xs leading-6" title={target.recordSha256}>
              {target.recordSha256.slice(0, 16)}…
            </span>
          </span>
        </span>
        <span lang={locale} className="grid gap-2 text-foreground">
          <span className="text-sm font-semibold">{meaning.label}</span>
          <span className="border-l-2 border-border pl-3 text-sm">{text}</span>
          <span className="text-sm">{declaration}</span>
        </span>
        {locale !== shown && (
          // The language is named in itself, marked as such inside a sentence of the interface's language.
          <span className="text-xs">
            {s.meaningLanguage.split('{language}')[0]}
            <span lang={locale}>{LOCALE_NAMES[locale]}</span>
            {s.meaningLanguage.split('{language}')[1]}
          </span>
        )}
      </DialogDescription>
      <div ref={passwordRef}>
        <Field label={s.password} error={invalid.password ? s.passwordRequired : undefined}>
          {(control) => <Input {...control} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
      </div>
      <TotpField label={s.code} value={code} onChange={setCode} error={invalid.code ? s.codeRequired : undefined} />
      <DialogFooter>
        <DialogClose ref={closeRef} render={<Button variant="outline" type="button" />}>
          {outdated ? m.app.close : m.app.cancel}
        </DialogClose>
        <Button type="submit" disabled={outdated}>
          {pending ? s.signing : target.kind === 'review' ? s.submitReview : s.submitApproval}
        </Button>
      </DialogFooter>
    </Form>
  );
}