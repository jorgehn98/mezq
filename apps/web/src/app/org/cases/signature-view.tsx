import type { SignatureView, SubmissionView } from '@mezq/contracts/reviews';
import { useId, type ReactNode } from 'react';
import { signatureMeaning } from '@mezq/contracts/signatures';
import { fill, useLocale, useMessages } from '~/i18n';
import { utcInstant } from '../../format.ts';

/**
 * The manifestation of an electronic signature (21 CFR 11.50, stage E5 «Firma»): who signed (the
 * name and the account's email copied when signing: two people may share a name) and in what role, the meaning's label in the interface's language and its
 * literal text as the signer was shown it, the instant in explicit UTC, the method and the hashes that
 * bind it to the record. The text is the stored one, never rebuilt here.
 */
export function SignatureManifest({ signature: s }: { signature: SignatureView }) {
  const m = useMessages();
  const t = m.app.review;
  const locale = useLocale();
  const label = signatureMeaning(s.meaningCode, s.meaningVersion)[locale].label;
  return (
    <section aria-label={`${label} ${s.signerName}`} className="grid gap-3 px-5 py-4">
      <p className="text-sm">
        <span className="font-semibold">{label}</span> <span>{s.signerName}</span> <span className="break-all text-muted-foreground">{`· ${s.signerEmail ?? t.unknownEmail}`}</span>
      </p>
      <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-3">
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.role}</dt>
          <dd>{m.app.roles[s.signerRole]}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.signedAt}</dt>
          <dd className="font-mono text-xs leading-6">{utcInstant(s.signedAt)}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.method}</dt>
          <dd>{t.methods[s.method]}</dd>
        </div>
      </dl>
      <div className="grid gap-1">
        <p className="text-xs text-muted-foreground">{fill(t.meaning, { version: s.meaningVersion })}</p>
        <blockquote lang={s.meaningLocale} className="border-l-2 border-border pl-3 text-sm">
          {s.meaningText}
        </blockquote>
      </div>
      <dl className="grid gap-2 text-xs">
        <div className="grid gap-0.5">
          <dt className="text-muted-foreground">{t.recordHash}</dt>
          <dd className="font-mono break-all">{s.recordSha256}</dd>
        </div>
        <div className="grid gap-0.5">
          <dt className="text-muted-foreground">{t.manifestHash}</dt>
          <dd className="font-mono break-all">{s.manifestSha256}</dd>
        </div>
        {s.previousSignatureSha256 && (
          <div className="grid gap-0.5">
            <dt className="text-muted-foreground">{t.chainedHash}</dt>
            <dd className="font-mono break-all">{s.previousSignatureSha256}</dd>
          </div>
        )}
      </dl>
    </section>
  );
}

/** Both signatures of a submission, the approval's still pending when it is. */
export function SignaturesBlock({ submission, headingId }: { submission: SubmissionView; headingId: string }) {
  const t = useMessages().app.review;
  return (
    <section aria-labelledby={headingId} className="grid gap-3">
      <h3 id={headingId} className="text-sm font-semibold">
        {t.signatures}
      </h3>
      <div className="divide-y rounded-lg border bg-card">
        <SignatureManifest signature={submission.reviewSignature} />
        {submission.approvalSignature ? <SignatureManifest signature={submission.approvalSignature} /> : <p className="px-5 py-4 text-sm text-muted-foreground">{t.pendingApproval}</p>}
      </div>
    </section>
  );
}

/**
 * The submissions given back to the reviewer, each with its return, the reviewer's signature as it
 * was manifested (§11.50): a returned submission's signature stays visible (REV-D3); and, where the
 * review was read whole, what it signed (`signed`).
 */
export function ReturnedSubmissions({ submissions, signed }: { submissions: SubmissionView[]; signed?: (submission: SubmissionView) => ReactNode }) {
  const m = useMessages();
  const t = m.app.review;
  const id = useId();
  const returned = submissions.filter((s) => s.returned);
  if (returned.length === 0) return null;
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h3 id={id} className="text-sm font-semibold">
        {t.returnedSubmissions}
      </h3>
      <ol className="divide-y rounded-lg border bg-card text-sm">
        {returned.map((s) => (
          <li key={s.id} className="grid gap-1">
            <p className="px-5 pt-4">{fill(t.submissionLine, { number: s.number, name: s.submittedBy.displayName ?? m.app.evaluation.none, date: utcInstant(s.submittedAt) })}</p>
            {s.returned && (
              <p className="px-5 break-words text-muted-foreground">
                {fill(t.returnedLine, { name: s.returned.returnedBy.displayName ?? m.app.evaluation.none, date: utcInstant(s.returned.returnedAt), reason: s.returned.reason })}
              </p>
            )}
            <SignatureManifest signature={s.reviewSignature} />
            {signed && <div className="px-5 pb-4">{signed(s)}</div>}
          </li>
        ))}
      </ol>
    </section>
  );
}
