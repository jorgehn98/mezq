import { Inbox } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { PageHeader } from '~/components/page-header';
import { buttonVariants } from '~/components/ui/button';
import { useLocale, useMessages } from '~/i18n';

/** `/app/o/:slug`: the records assigned to the user in this organization; none exist before E3. */
export default function MyWork() {
  const m = useMessages().app.myWork;
  const locale = useLocale();
  return (
    <>
      <PageHeader title={m.title} description={m.description} />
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
