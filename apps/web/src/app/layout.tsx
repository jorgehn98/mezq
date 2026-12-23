import { LOCALES } from '@mezq/contracts';
import { CASE_READERS } from '@mezq/contracts/cases';
import { DOCUMENT_READERS } from '@mezq/contracts/documents';
import { holdsAny, ORG_ADMINS, ORG_READERS } from '@mezq/contracts/orgs';
import { Building2, ChevronsUpDown, EyeOff, FileText, FolderOpen, Gauge, Inbox, KeyRound, Library, LogOut, ScrollText, ServerCog, UserRound, UserRoundPlus, Users, type LucideIcon } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, Navigate, NavLink, Outlet, useLocation, useMatch, useNavigate } from 'react-router';
import { PageSkeleton } from '~/components/page-skeleton';
import { StatusPage } from '~/components/status-page';
import { SkipLink } from '~/components/skip-link';
import { ThemeToggle } from '~/components/theme-toggle';
import { Button, buttonVariants } from '~/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu';
import { Wordmark } from '~/components/wordmark';
import { LOCALE_NAMES, setPreferredLocale, useLocale, useMessages, type Locale } from '~/i18n';
import { cn } from '~/lib/utils';
import { afterStep } from './auth/flow.ts';
import { AccountContext } from './account.ts';
import { InactivityWarning, SessionEndNotice } from './inactivity.tsx';
import { UploadsProvider } from './org/uploads.tsx';
import { useIsOperator, useMyOrganizations } from './queries.ts';
import { useSaveLocale, useSession, useSessionChanges, useSignOut } from './session.ts';
import { signOutOrAsk, unsavedChanges, UnsavedChangesContext } from './unsaved.ts';

// The authenticated app shell (SPA): only an active session gets past it.
export default function AppLayout() {
  const m = useMessages();
  const location = useLocation();
  const queryClient = useQueryClient();
  const session = useSession(true);
  useSessionChanges();
  const signOut = useSignOut();
  const saveLocale = useSaveLocale();
  // Remembers that this shell had an active session, to tell the login why it is back there.
  const [wasActive, setWasActive] = useState(false);
  // What signing out would lose; with any of it, it asks first (unsaved.ts).
  const [unsaved] = useState(unsavedChanges);
  const [asking, setAsking] = useState<{ changes: boolean; uploads: boolean }>();
  const user = session.data?.state === 'active' ? session.data.user : undefined;
  if (user && !wasActive) setWasActive(true);

  // The app speaks the account's language (IDN-D17), from sign-in and whenever it changes.
  const accountLocale = user?.locale;
  useEffect(() => {
    if (accountLocale) setPreferredLocale(accountLocale);
  }, [accountLocale]);
  // What was cached for another account of this browser is dropped (queries are keyed by account).
  const userId = user?.id;
  useEffect(() => {
    if (userId) queryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'as' && q.queryKey[1] !== userId });
  }, [userId, queryClient]);

  if (session.isPending) return <PageSkeleton />;
  // The session could not be read (a server or network failure): that is not a signed-out user.
  if (session.data === undefined) return <StatusPage code={m.errors.errorCode} title={m.errors.errorTitle} text={m.errors.errorText} retry />;
  const here = `${location.pathname}${location.search}`;
  if (!session.data) {
    // Without a session: to the login, back here afterwards; say why if the session just ended.
    return <Navigate to="/app/login" replace state={{ next: here, notice: wasActive ? 'ended' : undefined }} />;
  }
  if (!user) return <Navigate to={afterStep(session.data.state, here)} replace state={{ next: here }} />;

  function chooseLocale(locale: Locale) {
    if (!user) return;
    const saved = user.locale;
    setPreferredLocale(locale);
    saveLocale.mutate(locale, { onError: () => setPreferredLocale(saved) });
  }
  // Every sign-out the user asks for, asked before the session is revoked when something is unsaved:
  // once it is, the forced redirect to the login holds nothing back.
  const requestSignOut = () => signOutOrAsk(unsaved, () => setAsking({ changes: unsaved.has('content', 'decisions'), uploads: unsaved.has('uploads') }), () => signOut.mutate());
  const t = m.app.unsaved;
  const menu = { name: user.displayName, email: user.email, onLocale: chooseLocale, onSignOut: requestSignOut };

  return (
    // Keyed by account, once for the whole tree: a sign-in as someone else in another tab remounts
    // every page, so nothing typed for one account (a password, a TOTP code, a reason) is left in a
    // form for the next.
    <AccountContext key={user.id} value={user}>
      <UnsavedChangesContext value={unsaved}>
      <UploadsProvider>
      <SkipLink />
      <div className="min-h-dvh lg:grid lg:grid-cols-[16rem_1fr]">
        <aside className="sticky top-0 hidden h-dvh flex-col border-r bg-card lg:flex">
          <div className="flex h-14 items-center border-b px-5">
            <Link to="/app" aria-label={m.app.nav.myWork} className="-m-1 rounded-sm p-1">
              <Wordmark className="h-5" />
            </Link>
          </div>
          <div className="grid flex-1 content-start gap-3 p-3">
            <OrganizationSwitcher />
            <nav aria-label={m.app.nav.label}>
              <NavItems />
            </nav>
          </div>
          <div className="border-t p-3">
            <UserMenu {...menu} />
          </div>
        </aside>

        <div className="flex min-w-0 flex-col">
          <header className="flex h-14 items-center gap-3 border-b px-4 lg:px-8">
            <Link to="/app" aria-label={m.app.nav.myWork} className="-m-1 rounded-sm p-1 lg:hidden">
              <Wordmark className="h-5" />
            </Link>
            <div className="ml-auto flex items-center gap-2">
              <div className="lg:hidden">
                <OrganizationSwitcher compact />
              </div>
              <ThemeToggle />
              <div className="lg:hidden">
                <UserMenu {...menu} compact />
              </div>
            </div>
          </header>
          <nav aria-label={m.app.nav.label} className="overflow-x-auto border-b px-4 py-2 lg:hidden">
            <NavItems horizontal />
          </nav>
          <main id="main" tabIndex={-1} className="flex-1 px-4 py-8 outline-none sm:px-6 lg:px-8 lg:py-10">
            <div className="mx-auto w-full max-w-[72rem]">
              <SessionEndNotice session={session.data} />
              {(signOut.isError || saveLocale.isError) && (
                <div role="alert" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger">
                  <span>{signOut.isError ? m.app.user.signOutFailed : m.app.user.localeFailed}</span>
                  {signOut.isError && (
                    <Button variant="outline" size="sm" disabled={signOut.isPending} onClick={requestSignOut}>
                      {m.app.retry}
                    </Button>
                  )}
                </div>
              )}
              <Outlet />
            </div>
          </main>
        </div>
      </div>
      <InactivityWarning session={session} signOut={signOut} onSignOut={requestSignOut} />
      <Dialog open={asking !== undefined} onOpenChange={(open) => !open && setAsking(undefined)}>
        <DialogContent>
          {asking && (
            <>
              <DialogTitle>{asking.changes ? t.title : t.uploadsTitle}</DialogTitle>
              <DialogDescription>{asking.changes ? [t.signOutText, ...(asking.uploads ? [t.uploadsToo] : [])].join(' ') : t.uploadsText}</DialogDescription>
              <DialogFooter>
                <Button variant="outline" onClick={() => setAsking(undefined)}>
                  {asking.changes ? t.stay : t.keepSession}
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setAsking(undefined);
                    signOut.mutate();
                  }}
                >
                  {asking.changes ? t.signOut : t.signOutUploads}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      </UploadsProvider>
      </UnsavedChangesContext>
    </AccountContext>
  );
}

/** The organization in the URL (`/app/o/:slug/…`), if any. */
function useCurrentSlug(): string | undefined {
  return useMatch('/app/o/:slug/*')?.params.slug;
}

function NavItems({ horizontal = false }: { horizontal?: boolean }) {
  const m = useMessages().app.nav;
  const slug = useCurrentSlug();
  const orgs = useMyOrganizations();
  const operator = useIsOperator();
  const roles = orgs.data?.items.find((o) => o.slug === slug)?.roles ?? [];
  // The same role lists the API enforces (ORG-D2): only what it would answer appears.
  const items: { to: string; label: string; icon: LucideIcon; end?: boolean }[] = slug
    ? [
        { to: `/app/o/${slug}`, label: m.myWork, icon: Inbox, end: true },
        ...(holdsAny(roles, CASE_READERS) ? [{ to: `/app/o/${slug}/cases`, label: m.cases, icon: FolderOpen }] : []),
        ...(holdsAny(roles, DOCUMENT_READERS) ? [{ to: `/app/o/${slug}/documents`, label: m.documents, icon: FileText }] : []),
        ...(holdsAny(roles, ORG_READERS) ? [{ to: `/app/o/${slug}/members`, label: m.members, icon: Users }] : []),
        ...(holdsAny(roles, ORG_ADMINS) ? [{ to: `/app/o/${slug}/invitations`, label: m.invitations, icon: UserRoundPlus }] : []),
        ...(holdsAny(roles, ORG_READERS) ? [{ to: `/app/o/${slug}/audit`, label: m.audit, icon: ScrollText }] : []),
        ...(holdsAny(roles, ORG_ADMINS) ? [{ to: `/app/o/${slug}/ai-usage`, label: m.aiUsage, icon: Gauge }] : []),
        ...(holdsAny(roles, ORG_ADMINS) ? [{ to: `/app/o/${slug}/pseudonym-terms`, label: m.pseudonymTerms, icon: EyeOff }] : []),
      ]
    : [];
  if (operator.data) items.push({ to: '/app/ops', label: m.operator, icon: ServerCog }, { to: '/app/corpus', label: m.corpus, icon: Library });
  return (
    <ul className={cn('flex gap-1', horizontal ? 'flex-row' : 'flex-col')}>
      {items.map(({ to, label, icon: Icon, end }) => (
        <li key={to}>
          <NavLink
            to={to}
            end={end}
            className={({ isActive }) =>
              cn(
                // Active is marked by weight, background and a leading bar, not by colour alone.
                'relative flex h-9 items-center gap-2.5 rounded-md px-3 text-sm whitespace-nowrap transition-colors hover:bg-accent hover:text-accent-foreground',
                isActive
                  ? 'bg-accent font-medium text-accent-foreground before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-foreground forced-colors:before:bg-[Highlight]'
                  : 'text-muted-foreground',
              )
            }
          >
            <Icon aria-hidden className="size-4" />
            {label}
          </NavLink>
        </li>
      ))}
    </ul>
  );
}

function OrganizationSwitcher({ compact = false }: { compact?: boolean }) {
  const m = useMessages().app.org;
  const navigate = useNavigate();
  const slug = useCurrentSlug();
  const orgs = useMyOrganizations().data?.items ?? [];
  const current = orgs.find((o) => o.slug === slug);
  // Nothing to switch between (an operator has no memberships, ORG-D8).
  if (orgs.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={compact ? `${m.choose}: ${current?.name ?? m.none}` : undefined}
        className={cn(
          buttonVariants({ variant: compact ? 'ghost' : 'outline', size: compact ? 'icon' : 'default' }),
          !compact && 'h-auto w-full justify-between gap-3 px-3 py-2 text-left',
        )}
      >
        {compact ? (
          <Building2 aria-hidden className="size-4" />
        ) : (
          <>
            <span className="flex min-w-0 items-center gap-2.5">
              <Building2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="grid min-w-0">
                <span className="text-xs font-normal text-muted-foreground">{m.label}</span>
                <span className="truncate">{current?.name ?? m.none}</span>
              </span>
            </span>
            <ChevronsUpDown aria-hidden className="size-4 text-muted-foreground" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={compact ? 'end' : 'start'} className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{m.choose}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={slug ?? ''} onValueChange={(value: string) => void navigate(`/app/o/${value}`)}>
            {orgs.map((o) => (
              <DropdownMenuRadioItem key={o.slug} value={o.slug}>
                <span className="truncate">{o.name}</span>
                {o.status === 'suspended' && <span className="text-xs text-muted-foreground">· {m.suspended}</span>}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UserMenu({
  name,
  email,
  onLocale,
  onSignOut,
  compact = false,
}: {
  name: string;
  email: string;
  onLocale: (locale: Locale) => void;
  onSignOut: () => void;
  compact?: boolean;
}) {
  const m = useMessages().app.user;
  const locale = useLocale();
  const navigate = useNavigate();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={m.menu}
        className={cn(buttonVariants({ variant: 'ghost', size: compact ? 'icon' : 'default' }), !compact && 'h-11 w-full justify-start gap-2.5 px-2')}
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border bg-muted text-muted-foreground">
          <UserRound aria-hidden className="size-4" />
        </span>
        {!compact && <span className="truncate font-normal">{name}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={compact ? 'end' : 'start'} side={compact ? 'bottom' : 'top'} className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <span className="block truncate text-sm font-medium text-foreground">{name}</span>
            <span className="block truncate font-normal">{email}</span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{m.language}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={locale} onValueChange={(value: Locale) => onLocale(value)}>
            {LOCALES.map((l) => (
              <DropdownMenuRadioItem key={l} value={l} lang={l}>
                {LOCALE_NAMES[l]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => void navigate('/app/account/password')}>
          <KeyRound aria-hidden />
          {m.password}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onSignOut}>
          <LogOut aria-hidden />
          {m.signOut}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
