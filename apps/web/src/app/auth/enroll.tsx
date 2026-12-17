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
import { AuthPage } from './auth-page.tsx';
import { afterStep, readFlow } from './flow.ts';
import { holdLink, releaseLink, useLinkFragment } from './link-fragment.ts';
import { TotpField } from './totp-field.tsx';

/*
 * Tabs of one browser share the pending session, and each enrollment replaces the unverified factor
 * (IDN-D12). The page that enrolls holds this lock (the origin's, through the Web Locks API) while
 * its QR code is on screen. Another tab asks for it without waiting and, refused, offers to generate
 * a new code; that request steals the lock, and the tab it is taken from drops the code it showed.
 */
const ENROLL_LOCK = 'mezq.totp-enrollment';

/**
 * Takes the enrollment lock, by stealing it or only if it is free. Resolves to its release, or to
 * undefined when another tab holds it; `onLost` runs if another tab steals it later.
 */
function takeEnrollLock(steal: boolean, onLost: () => void): Promise<(() => void) | undefined> {
  if (!('locks' in navigator)) return Promise.resolve(() => undefined);
  return new Promise((granted) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    navigator.locks
      .request(ENROLL_LOCK, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
        if (!lock) return granted(undefined);
        granted(release);
        return held;
      })
      .catch(onLost);
  });
}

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
  // Set when another tab holds the enrollment lock, or took it from this one: enroll only when asked.
  const [manual, setManual] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const releaseLock = useRef<() => void>(undefined);
  useEffect(() => () => releaseLock.current?.(), []);
  // The link's token proves the mailbox once; a new code in this tab must not send it again.
  const proofToken = useRef(token);

  // Proving the mailbox (when the page opens from the link) and enrolling: each enrollment replaces
  // the previous unverified factor, so it runs once, and again only on request.
  const prepare = useMutation({
    mutationFn: async () => {
      const pending = proofToken.current;
      if (pending !== undefined) {
        const proof = validate(mailboxProofRequest, { token: pending });
        if (!proof.ok) throw new ApiError(400, 'invalid_proof');
        await api('/api/auth/mfa/proof', { method: 'POST', body: proof.data });
        proofToken.current = undefined;
        releaseLink('/app/enroll');
      }
      return api<MfaEnrollResponse>('/api/auth/mfa/enroll', { method: 'POST' });
    },
    // Without a QR code on screen there is nothing for the lock to guard.
    onError: () => {
      releaseLock.current?.();
      releaseLock.current = undefined;
    },
  });
  const { reset, mutate } = prepare;
  // The code shown here no longer works (another tab took the lock for a new one, or the session
  // changed): drop it, and generate a new one only on request.
  const drop = () => {
    reset();
    setCode('');
    setManual(true);
    setReplaced(true);
    releaseLock.current?.();
    releaseLock.current = undefined;
  };
  // The lock and storage callbacks fire later: they call the latest `drop`.
  const lost = useRef(drop);
  useEffect(() => {
    lost.current = drop;
  });
  const onLost = () => lost.current();

  const started = useRef(false);
  const ready = session.data?.state === 'mfa_enroll';
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    void takeEnrollLock(false, () => lost.current()).then((release) => {
      if (!release) return setManual(true);
      releaseLock.current = release;
      mutate();
    });
  }, [ready, mutate]);

  const generate = () =>
    void takeEnrollLock(true, onLost).then((release) => {
      releaseLock.current = release;
      mutate();
    });

  const shown = prepare.isSuccess;
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === SIGNAL_KEY && shown) lost.current();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [shown]);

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
            <Button type="button" variant="outline" className="justify-self-start" onClick={generate}>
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
