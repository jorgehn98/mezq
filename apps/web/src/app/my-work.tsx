import { Inbox } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { buttonVariants } from '~/components/ui/button';
import { useLocale, useMessages } from '~/i18n';

export default function MyWork() {
  const m = useMessages().app.myWork;
  const locale = useLocale();
  return (
    <>
      <title>{`${m.title} · Mezq`}</title>
      <header className="border-b pb-6">
        <h1 className="text-2xl font-medium tracking-tight">{m.title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{m.description}</p>
      </header>
      <div className="mt-8">
        <EmptyState
          icon={Inbox}
          title={m.emptyTitle}
          text={m.emptyText}
          action={
            <Link to={`/${locale}#how-it-works`} className={buttonVariants({ variant: 'outline' })}>
              {m.emptyAction}
            </Link>
          }
        />
      </div>
    </>
  );
}
