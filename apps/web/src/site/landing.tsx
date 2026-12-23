import { DEFAULT_LOCALE, type Locale } from '@mezq/contracts';
import { ArrowRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { SkipLink } from '~/components/skip-link';
import { ThemeToggle } from '~/components/theme-toggle';
import { Badge } from '~/components/ui/badge';
import { buttonVariants } from '~/components/ui/button';
import { Wordmark } from '~/components/wordmark';
import { localeFromPath, messagesFor, setPreferredLocale, suggestLocale, useLocale, useMessages } from '~/i18n';
import { cn } from '~/lib/utils';
import { ReviewSample } from './review-sample';
import type { Route } from './+types/landing';

// Provisional public landing (E0). Content, legal pages and access requests arrive in E6.

export const meta: Route.MetaFunction = ({ location }) => {
  const m = messagesFor(localeFromPath(location.pathname) ?? DEFAULT_LOCALE).site;
  return [
    { title: m.title },
    { name: 'description', content: m.description },
    { property: 'og:title', content: m.title },
    { property: 'og:description', content: m.description },
    { property: 'og:type', content: 'website' },
  ];
};

const container = 'mx-auto w-full max-w-[75rem] px-5 sm:px-8';
const SECTIONS = { how: 'how-it-works', principles: 'principles', limits: 'limits' } as const;

export default function Landing() {
  const m = useMessages().site;
  return (
    <>
      <SkipLink />
      <SiteHeader />
      <main id="main" tabIndex={-1} className="outline-none">
        <section className={cn(container, 'grid gap-14 pt-12 pb-20 lg:grid-cols-12 lg:gap-12 lg:pt-20 lg:pb-28')}>
          <div className="lg:col-span-6 lg:pt-6">
            <p className="eyebrow">{m.hero.eyebrow}</p>
            <h1 className="mt-5 text-4xl font-medium tracking-tighter text-balance sm:text-5xl">
              {m.hero.title} <span className="text-muted-foreground">{m.hero.titleAccent}</span>
            </h1>
            <p className="mt-6 max-w-[38rem] text-lg text-muted-foreground">{m.hero.lede}</p>
            <div className="mt-9 flex flex-wrap gap-3">
              <a href={`#${SECTIONS.how}`} className={buttonVariants({ size: 'lg' })}>
                {m.hero.primary}
                <ArrowRight aria-hidden data-icon="inline-end" />
              </a>
              <AppLink className={buttonVariants({ size: 'lg', variant: 'outline' })}>{m.hero.secondary}</AppLink>
            </div>
            <p className="mt-8 flex items-center gap-3 text-sm text-muted-foreground">
              <span aria-hidden className="h-px w-6 bg-brand" />
              {m.hero.note}
            </p>
          </div>
          <div className="lg:col-span-6 lg:pl-4">
            <ReviewSample m={m.sample} />
          </div>
        </section>

        <section id={SECTIONS.how} aria-labelledby="how-title" className="scroll-mt-6 border-t">
          <div className={cn(container, 'grid gap-12 py-20 lg:grid-cols-12 lg:py-28')}>
            <SectionIntro
              className="lg:col-span-4"
              id="how-title"
              eyebrow={m.how.eyebrow}
              title={m.how.title}
              intro={m.how.intro}
            />
            <ol className="grid gap-10 sm:grid-cols-3 sm:gap-8 lg:col-span-8">
              {m.how.steps.map((step, i) => (
                <li key={step.title} className="border-t border-foreground pt-5">
                  <p aria-hidden className="font-mono text-xs font-medium text-brand-foreground">
                    {String(i + 1).padStart(2, '0')}
                  </p>
                  <h3 className="mt-3 text-lg font-medium">{step.title}</h3>
                  <p className="mt-2 text-base text-muted-foreground">{step.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id={SECTIONS.principles} aria-labelledby="principles-title" className="scroll-mt-6 border-y bg-card">
          <div className={cn(container, 'py-20 lg:py-28')}>
            <SectionIntro id="principles-title" eyebrow={m.principles.eyebrow} title={m.principles.title} />
            <ul className="mt-12 grid gap-10 sm:grid-cols-2 lg:grid-cols-4 lg:gap-0">
              {m.principles.items.map((item) => (
                <li key={item.title} className="lg:border-l lg:px-6 lg:first:border-l-0 lg:first:pl-0">
                  <h3 className="text-lg font-medium">{item.title}</h3>
                  <p className="mt-2 text-base text-muted-foreground">{item.text}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section id={SECTIONS.limits} aria-labelledby="limits-title" className="scroll-mt-6">
          <div className={cn(container, 'grid gap-12 py-20 lg:grid-cols-12 lg:py-28')}>
            <SectionIntro
              className="lg:col-span-4"
              id="limits-title"
              eyebrow={m.limits.eyebrow}
              title={m.limits.title}
              intro={m.limits.intro}
            />
            <ul className="border-t lg:col-span-7 lg:col-start-6">
              {m.limits.items.map((item) => (
                <li key={item} className="flex items-baseline gap-4 border-b py-5 text-lg">
                  <span aria-hidden className="h-px w-4 shrink-0 translate-y-[-0.35em] bg-brand" />
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section aria-labelledby="closing-title" className={cn(container, 'pb-20 lg:pb-28')}>
          <div className="flex flex-col gap-6 rounded-lg border bg-card p-8 sm:flex-row sm:items-center sm:justify-between lg:p-12">
            <div className="max-w-2xl">
              <h2 id="closing-title" className="text-2xl font-medium tracking-tight">
                {m.closing.title}
              </h2>
              <p className="mt-2 text-base text-muted-foreground">{m.closing.text}</p>
            </div>
            <AppLink className={cn(buttonVariants({ size: 'lg', variant: 'outline' }), 'self-start sm:self-auto')}>{m.closing.action}</AppLink>
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}

/** Into the app, which opens in this page's language unless the visitor has chosen another. */
function AppLink({ className, children }: { className: string; children: ReactNode }) {
  const locale = useLocale();
  return (
    <Link to="/app" onClick={() => suggestLocale(locale)} className={className}>
      {children}
    </Link>
  );
}

function SectionIntro({
  id,
  eyebrow,
  title,
  intro,
  className,
}: {
  id: string;
  eyebrow: string;
  title: string;
  intro?: string;
  className?: string;
}) {
  return (
    <div className={className}>
      <p className="eyebrow">{eyebrow}</p>
      <h2 id={id} className="mt-4 text-3xl font-medium tracking-tight text-balance">
        {title}
      </h2>
      {intro && <p className="mt-4 max-w-[34rem] text-base text-muted-foreground">{intro}</p>}
    </div>
  );
}

function SiteHeader() {
  const common = useMessages().common;
  const m = useMessages().site.nav;
  const locale = useLocale();
  const other: Locale = locale === 'es' ? 'en' : 'es';
  return (
    <header className="border-b">
      <div className={cn(container, 'flex h-16 items-center gap-6')}>
        <Link to={`/${locale}`} aria-label={common.home} className="-m-1 rounded-sm p-1">
          <Wordmark className="h-[1.375rem]" />
        </Link>
        <nav aria-label={m.label} className="hidden md:block">
          <ul className="flex gap-1">
            {(['how', 'principles', 'limits'] as const).map((key) => (
              <li key={key}>
                <a
                  href={`#${SECTIONS[key]}`}
                  className="rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
                >
                  {m[key]}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <Link
            to={`/${other}`}
            onClick={() => setPreferredLocale(other)}
            hrefLang={other}
            lang={other}
            aria-label={common.otherLanguageLabel}
            className="rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            {common.otherLanguage}
          </Link>
          <ThemeToggle />
          <AppLink className={cn(buttonVariants({ variant: 'outline' }), 'ml-1')}>{m.signIn}</AppLink>
        </div>
      </div>
    </header>
  );
}

function SiteFooter() {
  const m = useMessages().site.footer;
  const legal = [m.privacy, m.terms, m.subprocessors, m.security];
  return (
    <footer className="border-t">
      <div className={cn(container, 'grid gap-10 py-12 sm:grid-cols-2')}>
        <div>
          <Wordmark className="h-5" />
          <p className="mt-3 text-sm text-muted-foreground">{m.tagline}</p>
          <p className="mt-6 text-xs text-muted-foreground">{m.rights}</p>
        </div>
        <div className="sm:justify-self-end">
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-medium">{m.legal}</h2>
            <Badge variant="outline">{m.soon}</Badge>
          </div>
          {/* Placeholders until the legal pages exist (E6); they are not links on purpose. */}
          <ul className="mt-3 grid gap-2 text-sm text-muted-foreground">
            {legal.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
        </div>
      </div>
    </footer>
  );
}
