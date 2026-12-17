import { LOCALES } from '@mezq/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Building2, ChevronsUpDown, Inbox, LogOut, UserRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet } from 'react-router';
import { SkipLink } from '~/components/skip-link';
import { ThemeToggle } from '~/components/theme-toggle';
import { Badge } from '~/components/ui/badge';
import { buttonVariants } from '~/components/ui/button';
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

// Authenticated app shell (SPA). E0 has no session or data: the organization and user menus are placeholders.

export default function AppLayout() {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } }));
  const m = useMessages().app;
  const locale = useLocale();
  // The SPA fallback is rendered in the default language; follow the stored preference after load.
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  return (
    <QueryClientProvider client={queryClient}>
      <SkipLink />
      <div className="min-h-dvh lg:grid lg:grid-cols-[16rem_1fr]">
        <aside className="sticky top-0 hidden h-dvh flex-col border-r bg-card lg:flex">
          <div className="flex h-14 items-center border-b px-5">
            <Link to="/app" aria-label={m.nav.myWork} className="-m-1 rounded-sm p-1">
              <Wordmark className="h-5" />
            </Link>
          </div>
          <div className="p-3">
            <OrganizationSwitcher />
          </div>
          <nav aria-label={m.nav.label} className="flex-1 px-3">
            <NavItems />
          </nav>
          <div className="border-t p-3">
            <UserMenu />
          </div>
        </aside>

        <div className="flex min-w-0 flex-col">
          <header className="flex h-14 items-center gap-3 border-b px-4 lg:px-8">
            <Link to="/app" aria-label={m.nav.myWork} className="-m-1 rounded-sm p-1 lg:hidden">
              <Wordmark className="h-5" />
            </Link>
            <div className="ml-auto flex items-center gap-2">
              <Badge variant="outline" title={m.previewHint}>
                {m.preview}
              </Badge>
              <ThemeToggle />
              <div className="lg:hidden">
                <UserMenu compact />
              </div>
            </div>
          </header>
          <nav aria-label={m.nav.label} className="border-b px-4 py-2 lg:hidden">
            <NavItems horizontal />
          </nav>
          <main id="main" tabIndex={-1} className="flex-1 px-4 py-8 outline-none sm:px-6 lg:px-8 lg:py-10">
            <div className="mx-auto w-full max-w-[72rem]">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
    </QueryClientProvider>
  );
}

function NavItems({ horizontal = false }: { horizontal?: boolean }) {
  const m = useMessages().app.nav;
  return (
    <ul className={cn('flex gap-1', horizontal ? 'flex-row' : 'flex-col')}>
      <li>
        <NavLink
          to="/app"
          end
          className={({ isActive }) =>
            cn(
              // Active is marked by weight, background and a leading bar, not by colour alone.
              'relative flex h-9 items-center gap-2.5 rounded-md px-3 text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
              isActive
                ? 'bg-accent font-medium text-accent-foreground before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-foreground'
                : 'text-muted-foreground',
            )
          }
        >
          <Inbox aria-hidden className="size-4" />
          {m.myWork}
        </NavLink>
      </li>
    </ul>
  );
}

function OrganizationSwitcher() {
  const m = useMessages().app.org;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(buttonVariants({ variant: 'outline' }), 'h-auto w-full justify-between gap-3 px-3 py-2 text-left')}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <Building2 aria-hidden className="size-4 text-muted-foreground" />
          <span className="grid min-w-0">
            <span className="text-xs font-normal text-muted-foreground">{m.label}</span>
            <span className="truncate">{m.none}</span>
          </span>
        </span>
        <ChevronsUpDown aria-hidden className="size-4 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{m.label}</DropdownMenuLabel>
          <DropdownMenuItem disabled>{m.none}</DropdownMenuItem>
        </DropdownMenuGroup>
        <p className="px-2 pt-1 pb-2 text-xs text-muted-foreground">{m.hint}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UserMenu({ compact = false }: { compact?: boolean }) {
  const m = useMessages().app.user;
  const locale = useLocale();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={m.menu}
        className={cn(
          buttonVariants({ variant: 'ghost', size: compact ? 'icon' : 'default' }),
          !compact && 'h-11 w-full justify-start gap-2.5 px-2',
        )}
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border bg-muted text-muted-foreground">
          <UserRound aria-hidden className="size-4" />
        </span>
        {!compact && <span className="truncate font-normal text-muted-foreground">{m.signedOut}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={compact ? 'end' : 'start'} side={compact ? 'bottom' : 'top'} className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{m.language}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={locale} onValueChange={(value: Locale) => setPreferredLocale(value)}>
            {LOCALES.map((l) => (
              <DropdownMenuRadioItem key={l} value={l} lang={l}>
                {LOCALE_NAMES[l]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>
          <LogOut aria-hidden />
          {m.signOut}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
