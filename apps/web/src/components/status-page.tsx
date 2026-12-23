import { SkipLink } from '~/components/skip-link';
import { Button, buttonVariants } from '~/components/ui/button';
import { Wordmark } from '~/components/wordmark';
import { useLocale, useMessages } from '~/i18n';

/** Full-page error state: what happened in plain words and one way forward. */
export function StatusPage({ code, title, text, retry = false }: { code: string; title: string; text: string; retry?: boolean }) {
  const m = useMessages();
  const home = `/${useLocale()}`;
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-[75rem] flex-col px-5 sm:px-8">
      <title>{`${title} · Mezq`}</title>
      <SkipLink />
      <header className="py-6">
        {/* Plain links: after an error a full page load is the safest way back. */}
        <a href={home} aria-label={m.common.home} className="inline-block rounded-sm">
          <Wordmark className="h-[1.375rem]" />
        </a>
      </header>
      <main id="main" tabIndex={-1} className="flex max-w-xl flex-1 flex-col justify-center pb-24 outline-none">
        <p className="eyebrow">{code}</p>
        <h1 className="mt-4 text-3xl font-medium tracking-tight">{title}</h1>
        <p className="mt-3 text-base text-muted-foreground">{text}</p>
        <div className="mt-8 flex flex-wrap gap-3">
          {retry && <Button onClick={() => window.location.reload()}>{m.errors.retry}</Button>}
          <a href={home} className={buttonVariants({ variant: retry ? 'outline' : 'default' })}>
            {m.errors.home}
          </a>
        </div>
      </main>
    </div>
  );
}
