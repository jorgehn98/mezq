import { mailboxProofRequest, mfaVerifyRequest, type AuthStepResponse, type MfaEnrollResponse, type MfaVerifyRequest } from '@mezq/contracts/auth';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageSkeleton } from '~/components/page-skeleton';
import { Button } from '~/components/ui/button';
import { Skeleton } from '~/components/ui/skeleton';
import { fill, useMessages } from '~/i18n';
import { api, ApiError, isApiError } from '../api.ts';
import { errorText } from '../errors.ts';
import { validate } from '../forms.ts';
import { announceSessionChange, SESSION_KEY, SIGNAL_KEY, useSession, useSessionChanges, type Session } from '../session.ts';
import { AuthPage } from './auth-page.tsx';
import { afterStep, readFlow } from './flow.ts';
import { takeEnrollLock } from './enroll-lock.ts';
import { holdLink, releaseLink, useLinkFragment } from './link-fragment.ts';
import { TotpField } from './totp-field.tsx';

/** An enrollment whose lock request is no longer the current one: it stops before enrolling. */
class StaleOperation extends Error {}

/**
 * TOTP enrollment (IDN-D14). The session must first prove it reads the account's mailbox: the
 * invitation already did, or the link mailed at sign-in (`/app/enroll#token=…`) does it here.
 * Without the proof the page offers a new link, at most one every ten minutes.
 */
export default function Enroll() {
  const link = useLinkFragment();
  // A new link starts over: its proof, then a new enrollment. A spent token leaves without a remount.
  return <EnrollFlow key={link.version} token={link.params?.get('token') ?? undefined} onProved={link.forget} />;
}

function EnrollFlow({ token, onProved }: { token: string | undefined; onProved: () => void }) {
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
  // Without the Web Locks API tabs cannot coordinate, so the code is generated only on request; with
  // it, also when another tab holds the enrollment lock or took it from this one.
  const coordinated = 'locks' in navigator;
  const [manual, setManual] = useState(() => !coordinated);
  const [replaced, setReplaced] = useState(false);
  const releaseLock = useRef<() => void>(undefined);
  // The current request for the lock: a newer one, a stolen lock or leaving the page makes it stale.
  const operation = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current += 1;
      releaseLock.current?.();
      releaseLock.current = undefined;
    };
  }, []);
  // The link's token proves the mailbox once; a new code in this tab must not send it again.
  const proofToken = useRef(token);

  // Proving the mailbox (when the page opens from the link) and enrolling: each enrollment replaces
  // the previous unverified factor, so it runs once, and again only on request.
  // Its variable is the lock request it runs for (`operation`).
  const prepare = useMutation<MfaEnrollResponse, Error, number>({
    mutationFn: async (id) => {
      const pending = proofToken.current;
      if (pending !== undefined) {
        const proof = validate(mailboxProofRequest, { token: pending });
        if (!proof.ok) throw new ApiError(400, 'invalid_proof');
        await api('/api/auth/mfa/proof', { method: 'POST', body: proof.data });
        proofToken.current = undefined;
        // The session is proven now: the page must not go back to asking for the link.
        queryClient.setQueryData<Session | null>(SESSION_KEY, (s) => (s?.state === 'mfa_enroll' ? { ...s, mailboxProven: true } : s));
        releaseLink('/app/enroll');
        onProved();
        // Another tab may have taken the lock, or the page left, while the proof was on its way.
        if (!mounted.current || operation.current !== id) throw new StaleOperation();
      }
      return api<MfaEnrollResponse>('/api/auth/mfa/enroll', { method: 'POST' });
    },
    // Without a QR code on screen there is nothing for the lock to guard.
    onError: (_error, id) => {
      if (id !== operation.current) return;
      releaseLock.current?.();
      releaseLock.current = undefined;
    },
  });
  // A proof whose answer was lost may have reached the server: the session says so, and its token is not sent again.
  const retry = async () => {
    const fresh = (await session.refetch()).data;
    if (fresh?.state === 'mfa_enroll' && fresh.mailboxProven) proofToken.current = undefined;
    latest.current.start(true);
  };
  const { reset, mutate } = prepare;
  // The code shown here no longer works (another tab took the lock for a new one, or the session
  // changed): drop it, and generate a new one only on request. reset() detaches this page from an
  // enrollment still in flight, so its answer is ignored.
  const drop = () => {
    operation.current += 1;
    reset();
    setCode('');
    setManual(true);
    setReplaced(true);
    releaseLock.current?.();
    releaseLock.current = undefined;
  };
  /** Takes the lock (stealing it, or only if free) and enrolls, unless the request went stale meanwhile. */
  const start = (steal: boolean) => {
    const id = ++operation.current;
    if (!coordinated) return mutate(id);
    const current = () => mounted.current && operation.current === id;
    void takeEnrollLock(navigator.locks, steal, current, () => latest.current.drop()).then((release) => {
      if (!current()) return release?.();
      if (!release) return setManual(true);
      releaseLock.current = release;
      mutate(id);
    });
  };
  // The lock, storage and effect callbacks call the latest functions.
  const latest = useRef({ drop, start });
  useEffect(() => {
    latest.current = { drop, start };
  });

  const started = useRef(false);
  const ready = session.data?.state === 'mfa_enroll';
  // The session says whether the mailbox is proven: without the proof and without a link to prove it,
  // the page asks for the link at once instead of trying an enrollment it knows will be refused.
  const awaitingProof = session.data?.state === 'mfa_enroll' && !session.data.mailboxProven && token === undefined;
  useEffect(() => {
    if (!ready || awaitingProof || manual || started.current) return;
    started.current = true;
    latest.current.start(false);
  }, [ready, awaitingProof, manual]);

  const shown = prepare.isSuccess;
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === SIGNAL_KEY && shown) latest.current.drop();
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
  if (session.data === undefined && !verify.isSuccess) {
    return (
      <AuthPage title={t.title}>
        <div className="grid gap-5">
          <FormMessage tone="error">{errorText(m, session.error)}</FormMessage>
          <Button variant="outline" className="justify-self-start" disabled={session.isFetching} onClick={() => void session.refetch()}>
            {m.app.retry}
          </Button>
        </div>
      </AuthPage>
    );
  }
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
          <Link to="/app/login" state={{ next: flow.next }} className="justify-self-start text-sm text-link underline underline-offset-4 hover:decoration-2">
            {m.auth.verify.restart}
          </Link>
        </div>
      </AuthPage>
    );
  }

  const needsProof = awaitingProof || (isApiError(prepare.error) && (prepare.error.code === 'mailbox_proof_required' || prepare.error.code === 'invalid_proof'));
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
      <Form pending={verify.isPending} onSubmit={submit} className="grid gap-5">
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
            <Button type="submit" size="lg">
              {t.submit}
            </Button>
          </>
        ) : manual && prepare.isIdle ? (
          <div className="grid gap-4">
            <FormMessage tone="info">{replaced ? t.replaced : coordinated ? t.otherTab : t.noLocks}</FormMessage>
            <Button type="button" variant="outline" className="justify-self-start" onClick={() => start(true)}>
              {replaced || coordinated ? t.newCode : t.generate}
            </Button>
          </div>
        ) : prepare.error ? (
          <Button type="button" variant="outline" className="justify-self-start" onClick={() => void retry()}>
            {m.app.retry}
          </Button>
        ) : (
          <div role="status" className="grid gap-3">
            <span className="sr-only">{t.preparing}</span>
            <Skeleton aria-hidden className="size-44" />
            <Skeleton aria-hidden className="h-4 w-64" />
          </div>
        )}
      </Form>
    </AuthPage>
  );
}
