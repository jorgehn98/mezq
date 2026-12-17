import type { ReactNode } from 'react';
import { SkipLink } from '~/components/skip-link';
import { ThemeToggle } from '~/components/theme-toggle';
import { Button } from '~/components/ui/button';
import { Wordmark } from '~/components/wordmark';
import { setPreferredLocale, useLocale, useMessages } from '~/i18n';

/** The frame of the sign-in screens: brand, language and theme, and one centred panel. */
export function AuthPage({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  const m = useMessages();
  const locale = useLocale();
  const other = locale === 'es' ? 'en' : 'es';
  return (
    <>
      <SkipLink />
      <div className="mx-auto flex min-h-dvh w-full max-w-[75rem] flex-col px-5 sm:px-8">
        <header className="flex items-center justify-between py-6">
          <a href={`/${locale}`} aria-label={m.common.home} className="-m-1 rounded-sm p-1">
            <Wordmark className="h-[1.375rem]" />
          </a>
          <div className="flex items-center gap-1">
            <Button variant="ghost" lang={other} title={m.common.otherLanguageLabel} onClick={() => setPreferredLocale(other)}>
              {m.common.otherLanguage}
            </Button>
            <ThemeToggle />
          </div>
        </header>
        <main id="main" tabIndex={-1} className="flex flex-1 justify-center pt-6 pb-24 outline-none sm:pt-14">
          <div className="w-full max-w-md">
            <title>{`${title} · Mezq`}</title>
            <div className="rounded-xl border bg-card p-6 sm:p-8">
              <h1 className="text-2xl font-medium tracking-tight text-balance">{title}</h1>
              {text && <p className="mt-2 text-sm text-muted-foreground">{text}</p>}
              <div className="mt-6">{children}</div>
            </div>
          </div>
        </main>
      </div>
    </>
  );
}
