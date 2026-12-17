import { mailboxProofRequest, mfaVerifyRequest, type AuthStepResponse, type MfaEnrollResponse, type MfaVerifyRequest } from '@mezq/contracts/auth';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { focusFirstInvalid, FormMessage } from '~/components/field';
import { PageSkeleton } from '~/components/page-skeleton';
import { Button } from '~/components/ui/button';
import { Skeleton } from '~/components/ui/skeleton';
import { fill, useMessages } from '~/i18n';
import { api, ApiError, isApiError } from '../api.ts';
import { errorText } from '../errors.ts';
import { validate } from '../forms.ts';
import { announceSessionChange, SIGNAL_KEY, useSession, useSessionChanges } from '../session.ts';
import { ENROLL_SIGNAL, fromOtherTab, markEnrolling, otherTabEnrolling } from './enroll-tabs.ts';
import { AuthPage } from './auth-page.tsx';
import { afterStep, readFlow } from './flow.ts';
import { holdLink, releaseLink, useLinkFragment } from './link-fragment.ts';
import { TotpField } from './totp-field.tsx';

/**
 * TOTP enrollment (IDN-D14). The session must first prove it reads the account's mailbox: the
 * invitation already did, or the link mailed at sign-in (`/app/enroll#token=…`) does it here.
 * Without the proof the page offers a new link, at most one every ten minutes.
 */
export default function Enroll() {
  const token = useLinkFragment()?.get('token') ?? undefined;
  // A new link starts over: its proof, then a new enrollment.
  return <EnrollFlow key={token ?? ''} token={token} />;
}

function EnrollFlow({ token }: { token: string | undefined }) {
  const m = useMessages();
  const t = m.auth.enroll;
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const flow = readFlow(location.state);

  const session = useSession();
  // Another tab may finish (or replace) this pending sign-in; this page follows it.
  useSessionChanges();
  const [code, setCode] = useState('');
  const [invalidCode, setInvalidCode] = useState(false);
  // Another tab of this browser already shows a QR code: enroll here only when asked (enroll-tabs.ts).
  const [manual, setManual] = useState(otherTabEnrolling);
  const [replaced, setReplaced] = useState(false);

  // Proving the mailbox (when the page opens from the link) and enrolling run once: each enrollment
  // replaces the previous unverified factor, so a second call would invalidate the QR on screen.
  const prepare = useMutation({
    mutationFn: async () => {
      if (token !== undefined) {
        const proof = validate(mailboxProofRequest, { token });
        if (!proof.ok) throw new ApiError(400, 'invalid_proof');
        await api('/api/auth/mfa/proof', { method: 'POST', body: proof.data });
        releaseLink('/app/enroll');
      }
      const enrollment = await api<MfaEnrollResponse>('/api/auth/mfa/enroll', { method: 'POST' });
      // Only a QR code actually shown makes the other tabs wait.
      markEnrolling();
      return enrollment;
    },
  });
  const started = useRef(false);
  const ready = session.data?.state === 'mfa_enroll';
  useEffect(() => {
    if (ready && !manual && !started.current) {
      started.current = true;
      prepare.mutate();
    }
  }, [ready, manual, prepare]);

  // A new code in another tab, or a change of session, makes the QR code and key shown here useless:
  // they are dropped, and a new one is generated only on request.
  const shown = prepare.isSuccess;
  const { reset } = prepare;
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const elsewhere = event.key === ENROLL_SIGNAL ? fromOtherTab(event.newValue) : event.key === SIGNAL_KEY && shown;
      if (!elsewhere) return;
      reset();
      setCode('');
      setManual(true);
      setReplaced(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [shown, reset]);

  const link = useMutation({ mutationFn: () => api('/api/auth/mfa/link', { method: 'POST' }) });
  const verify = useMutation({
    mutationFn: (body: MfaVerifyRequest) => api<AuthStepResponse>('/api/auth/mfa/verify', { method: 'POST', body }),
    onSuccess: ({ state }) => {
      queryClient.clear();
      announceSessionChange();
      void navigate(afterStep(state, flow.next), { replace: true });
    },
    onError: () => setCode(''),
  });

  if (session.isPending) return <PageSkeleton />;
  if (session.data === null && !verify.isSuccess) {
    // Opened without a session (a link from the mail): sign in first; the token waits in memory.
    if (token) holdLink('/app/enroll', new URLSearchParams({ token }));
    return <Navigate to="/app/login" replace state={{ next: token ? '/app/enroll' : flow.next }} />;
  }
  if (session.data && !ready && !verify.isSuccess) return <Navigate to={afterStep(session.data.state, flow.next)} replace />;

  const expired = [prepare.error, verify.error, link.error].some((e) => isApiError(e) && e.code === 'unauthenticated');
  if (expired) {
    return (
      <AuthPage title={t.title}>
        <div className="grid gap-5">
          <FormMessage tone="error">{t.expired}</FormMessage>
          <Link to="/app/login" className="justify-self-start text-sm text-link underline underline-offset-4 hover:decoration-2">
            {m.auth.verify.restart}
          </Link>
        </div>
      </AuthPage>
    );
  }

  const needsProof = isApiError(prepare.error) && (prepare.error.code === 'mailbox_proof_required' || prepare.error.code === 'invalid_proof');
  if (needsProof) {
    const linkMessage =
      link.isSuccess ? (
        <FormMessage tone="success">{t.linkSent}</FormMessage>
      ) : isApiError(link.error, 429) ? (
        <FormMessage tone="info">{fill(t.linkWait, { minutes: Math.ceil((link.error.retryAfter ?? 600) / 60) })}</FormMessage>
      ) : link.error ? (
        <FormMessage tone="error">{errorText(m, link.error)}</FormMessage>
      ) : null;
    return (
      <AuthPage title={t.proofTitle}>
        <div className="grid gap-5">
          {isApiError(prepare.error) && prepare.error.code === 'invalid_proof' ? (
            <FormMessage tone="error">{t.proofInvalid}</FormMessage>
          ) : (
            <p className="text-sm">{t.proofText}</p>
          )}
          <p className="text-sm text-muted-foreground">{t.proofHint}</p>
          {linkMessage}
          <Button variant="outline" className="justify-self-start" disabled={link.isPending || link.isSuccess} onClick={() => link.mutate()}>
            {t.sendLink}
          </Button>
        </div>
      </AuthPage>
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(mfaVerifyRequest, { code: code.trim() });
    setInvalidCode(!checked.ok);
    if (checked.ok) verify.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  const enrollment = prepare.data;
  const failure = prepare.error ? errorText(m, prepare.error) : verify.error && (isApiError(verify.error, 401) ? m.auth.verify.invalid : errorText(m, verify.error));
  return (
    <AuthPage title={t.title} text={t.text}>
      <form noValidate onSubmit={submit} className="grid gap-5">
        {failure && <FormMessage tone="error">{failure}</FormMessage>}
        {enrollment ? (
          <>
            <div className="grid gap-3">
              <p className="text-sm">{t.scan}</p>
              {/* Supabase's SVG, drawn from the otpauth URI on the server; nothing is sent elsewhere. White
                  in both themes: scanners need dark modules on a light ground (DESIGN.md §3). */}
              <img src={enrollment.qrCode} alt={t.qrAlt} width={176} height={176} className="size-44 rounded-md border bg-white p-2" />
              <p className="text-sm text-muted-foreground">{t.manual}</p>
              <code className="justify-self-start rounded-md bg-muted px-2 py-1 font-mono text-sm break-all select-all">
                {enrollment.secret.match(/.{1,4}/g)?.join(' ')}
              </code>
            </div>
            <TotpField label={t.code} value={code} onChange={setCode} error={invalidCode ? m.auth.fields.code : undefined} />
            <Button type="submit" size="lg" disabled={verify.isPending}>
              {t.submit}
            </Button>
          </>
        ) : manual && prepare.isIdle ? (
          <div className="grid gap-4">
            <FormMessage tone="info">{replaced ? t.replaced : t.otherTab}</FormMessage>
            <Button type="button" variant="outline" className="justify-self-start" onClick={() => prepare.mutate()}>
              {t.newCode}
            </Button>
          </div>
        ) : (
          !prepare.error && (
            <div role="status" className="grid gap-3">
              <span className="sr-only">{t.preparing}</span>
              <Skeleton aria-hidden className="size-44" />
              <Skeleton aria-hidden className="h-4 w-64" />
            </div>
          )
        )}
      </form>
    </AuthPage>
  );
}
