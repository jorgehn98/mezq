import { isApiError } from '../../api.ts';
import { MEANING_OF_SIGNATURE, type SignatureKind } from '@mezq/contracts/reviews';
import { SIGNATURE_DECLARATION_VERSION, SIGNATURE_MEANING_VERSION, signatureDeclaration, signatureMeaning, signatureMeaningText } from '@mezq/contracts/signatures';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Button } from '~/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { Input } from '~/components/ui/input';
import { fill, useMessages, type Messages } from '~/i18n';
import { useAccount } from '../../account.ts';
import { errorText } from '../../errors.ts';
import { SESSION_KEY } from '../../session.ts';
import { TotpField } from '../../auth/totp-field.tsx';
import { rememberSpentCode, signReview, wasSpent } from './review-data.ts';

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

/** A refused signature in words: generic for the secrets (never which one), the wait for a reused code, the record that changed, else the refusal's. */
function signErrorText(m: Messages, error: { refusal: unknown; reused: boolean }): string {
  const s = m.app.review.sign;
  if (isApiError(error.refusal, 401)) return error.reused ? s.codeReused : s.invalidCredentials;
  if (isApiError(error.refusal, 409) && error.refusal.code === 'stale') return s.stale;
  return reviewErrorText(m, error.refusal);
}

/** A refusal of a review command in words: the review's own text, else the API's. */
export function reviewErrorText(m: Messages, error: unknown): string {
  const own = m.app.review.refusals as Record<string, string>;
  return (isApiError(error) && own[error.code]) || errorText(m, error);
}

/**
 * The signature dialog (stage E5, «Interfaz»), the same for the reviewer's submission and the
 * approver's approval: the case and revision, the record's hash, the meaning's literal text and the
 * declaration from the shared catalog (@mezq/contracts/signatures, DESIGN.md §12) in the language of
 * the account, which is the one the server stores (REV-D6), then password and TOTP. The secrets live
 * only in this form's state: never in a query cache (no useMutation, whose cache keeps its
 * variables), a URL or a log; they are cleared after every answer, and the form unmounts with the
 * dialog. A refusal never says which secret was wrong.
 */
export function SignatureDialog({ target, onClose, onSigned }: { target: SignatureTarget | undefined; onClose: () => void; onSigned: () => void }) {
  return (
    <Dialog open={target !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-xl overflow-y-auto">{target && <SignatureForm target={target} onClose={onClose} onSigned={onSigned} />}</DialogContent>
    </Dialog>
  );
}

function SignatureForm({ target, onClose, onSigned }: { target: SignatureTarget; onClose: () => void; onSigned: () => void }) {
  const m = useMessages();
  const t = m.app.review;
  const s = t.sign;
  const account = useAccount();
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [invalid, setInvalid] = useState({ password: false, code: false });
  // The last refusal, said in the language shown now; a reused code is told apart once, when it is refused.
  const [error, setError] = useState<{ refusal: unknown; reused: boolean }>();
  const [pending, setPending] = useState(false);
  const passwordRef = useRef<HTMLDivElement>(null);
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
      await signReview(target.slug, target.caseId, target.evaluationId, target.kind, {
        expectedRecordSha256: target.recordSha256,
        meaningCode,
        meaningVersion,
        meaningLocale: locale,
        declarationVersion: SIGNATURE_DECLARATION_VERSION,
        ...secrets,
      });
      await rememberSpentCode(secrets.code);
      onSigned();
      onClose();
    } catch (refusal) {
      // A 401 may have ended the session (the fifth wrong secret locks the account), and a changed meaning may be the account's language: read it again.
      if (isApiError(refusal, 401) || (isApiError(refusal, 409) && refusal.code === 'meaning_changed')) void queryClient.invalidateQueries({ queryKey: SESSION_KEY });
      setError({ refusal, reused: isApiError(refusal, 401) && (await wasSpent(secrets.code)) });
      passwordRef.current?.querySelector('input')?.focus();
    } finally {
      setPending(false);
    }
  }

  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="grid gap-4">
      <DialogTitle>{fill(target.kind === 'review' ? s.reviewTitle : s.approvalTitle, { reference: target.reference })}</DialogTitle>
      <DialogDescription>{s.text}</DialogDescription>
      {error && <FormMessage tone="error">{signErrorText(m, error)}</FormMessage>}
      <dl className="grid gap-3 rounded-md border bg-muted px-3 py-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">{s.case}</dt>
          <dd className="text-xs leading-6">
            <span className="font-mono">{target.reference}</span> · {fill(s.revision, { number: target.revisionNumber })}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{s.record}</dt>
          <dd className="font-mono text-xs leading-6" title={target.recordSha256}>
            {target.recordSha256.slice(0, 16)}…
          </dd>
        </div>
      </dl>
      <section aria-label={s.meaning} lang={locale} className="grid gap-2">
        <p className="text-sm font-semibold">{meaning.label}</p>
        <blockquote className="border-l-2 border-border pl-3 text-sm">{text}</blockquote>
        <p className="text-sm">
          <span className="sr-only">{s.declaration}: </span>
          {declaration}
        </p>
      </section>
      <div ref={passwordRef}>
        <Field label={s.password} error={invalid.password ? s.passwordRequired : undefined}>
          {(control) => <Input {...control} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
      </div>
      <TotpField label={s.code} value={code} onChange={setCode} error={invalid.code ? s.codeRequired : undefined} />
      <DialogFooter>
        <DialogClose render={<Button variant="outline" type="button" />}>{m.app.cancel}</DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? s.signing : target.kind === 'review' ? s.submitReview : s.submitApproval}
        </Button>
      </DialogFooter>
    </form>
  );
}