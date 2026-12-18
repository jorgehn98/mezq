import { CASE_READERS } from '@mezq/contracts/cases';
import { holdsAny, type CommandResponse } from '@mezq/contracts/orgs';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';
import { useState } from 'react';
import { Link, NavLink, Outlet, useParams } from 'react-router';
import { FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { buttonVariants } from '~/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '~/components/ui/dropdown-menu';
import { fill, useMessages } from '~/i18n';
import { cn } from '~/lib/utils';
import { useAccountKey } from '../../account.ts';
import { api, ApiError } from '../../api.ts';
import { CommandDialog, type Command } from '../../command-dialog.tsx';
import { useOrganization } from '../context.ts';
import { PageError } from '../page-error.tsx';
import { AssignmentFields, useAssignment } from './assignment.tsx';
import { caseBase, readCase, type CaseContext } from './data.ts';
import { CaseStateBadge } from './state-badge.tsx';

type Action = 'reopen' | 'withdraw' | 'reassign';

/**
 * `/app/o/:slug/cases/:caseId`: one case, its header and the commands the API says the user may run
 * (reopen, withdraw, reassign, each with a reason), over its content, history and audit trail.
 */
export default function CasePage() {
  const m = useMessages();
  const t = m.app.cases;
  const org = useOrganization();
  const caseId = useParams().caseId ?? '';
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const allowed = holdsAny(org.roles, CASE_READERS);
  const detail = useQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'detail', caseId],
    queryFn: () => readCase(org.slug, caseId),
    enabled: allowed,
  });
  const [action, setAction] = useState<Action>();
  // Kept as a choice of text, so it follows a change of language.
  const [notice, setNotice] = useState<'reopened' | 'withdrawn' | 'reassigned' | 'reassignUnchanged'>();
  const assignment = useAssignment(org.slug, detail.data, action === 'reassign');

  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;
  if (detail.isPending) return <ContentSkeleton />;
  if (detail.error) return <PageError error={detail.error} onRetry={() => void detail.refetch()} />;
  const c = detail.data;
  const base = caseBase(org.slug, c.id);
  const refreshAll = () => queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases'] });
  const context: CaseContext = { org, detail: c, refresh: async () => (await detail.refetch()).data };

  function command(a: Action): Command {
    const reference = c.reference;
    if (a === 'reassign') {
      return {
        title: fill(t.actions.reassignTitle, { reference }),
        text: t.actions.reassignText,
        submit: t.actions.reassign,
        reason: true,
        extra: <AssignmentFields state={assignment} />,
        valid: assignment.valid,
        run: (reason) => api<CommandResponse>(`${base}/assignment`, { method: 'POST', body: { ...assignment.body(), reason } }),
        onDone: (result) => {
          setNotice((result as CommandResponse).status === 'unchanged' ? 'reassignUnchanged' : 'reassigned');
          void refreshAll();
        },
      };
    }
    return {
      title: fill(a === 'reopen' ? t.actions.reopenTitle : t.actions.withdrawTitle, { reference }),
      text: a === 'reopen' ? t.actions.reopenText : t.actions.withdrawText,
      submit: a === 'reopen' ? t.actions.reopen : t.actions.withdraw,
      destructive: a === 'withdraw',
      reason: true,
      run: (reason) => api<CommandResponse>(`${base}/${a}`, { method: 'POST', body: { reason } }),
      onDone: () => {
        setNotice(a === 'reopen' ? 'reopened' : 'withdrawn');
        void refreshAll();
      },
    };
  }

  const p = c.permissions;
  const actions: Action[] = [...(p.reopen ? (['reopen'] as const) : []), ...(p.reassign ? (['reassign'] as const) : []), ...(p.withdraw ? (['withdraw'] as const) : [])];
  const tabs = [
    { to: '', label: t.tabs.content, end: true },
    { to: 'history', label: t.tabs.history },
    { to: 'audit', label: t.tabs.audit },
  ];
  return (
    <>
      <Link to={`/app/o/${org.slug}/cases`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-link underline-offset-4 hover:underline">
        <ArrowLeft aria-hidden className="size-4" />
        {t.back}
      </Link>
      <PageHeader
        title={c.title ?? t.untitled}
        description={fill(t.headerLine, { reference: c.reference, number: c.head.number, state: t.states[c.state] })}
        actions={
          actions.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger className={buttonVariants({ variant: 'outline' })}>
                <MoreHorizontal aria-hidden data-icon="inline-start" />
                {t.actions.menu}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                {actions.map((a) => (
                  <DropdownMenuItem
                    key={a}
                    variant={a === 'withdraw' ? 'destructive' : 'default'}
                    onClick={() => {
                      setNotice(undefined);
                      setAction(a);
                    }}
                  >
                    {t.actions[a]}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }
      />
      <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.state}</dt>
          <dd>
            <CaseStateBadge state={c.state} evaluating={c.evaluationInProgress} />
          </dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.reference}</dt>
          <dd className="font-mono text-xs leading-6">{c.reference}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.reviewer}</dt>
          <dd>{c.reviewer?.displayName ?? t.unassigned}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.approver}</dt>
          <dd>{c.approver?.displayName ?? t.unassigned}</dd>
        </div>
        <div className="grid gap-1">
          <dt className="text-xs text-muted-foreground">{t.createdBy}</dt>
          <dd>{c.createdBy.displayName ?? '—'}</dd>
        </div>
      </dl>
      {notice && (
        <div className="mt-4">
          <FormMessage tone="success">{t.actions[notice]}</FormMessage>
        </div>
      )}
      <nav aria-label={t.tabs.label} className="mt-6 overflow-x-auto border-b">
        <ul className="flex gap-1">
          {tabs.map((tab) => (
            <li key={tab.label}>
              <NavLink
                to={tab.to ? `/app/o/${org.slug}/cases/${c.id}/${tab.to}` : `/app/o/${org.slug}/cases/${c.id}`}
                end={tab.end}
                className={({ isActive }) =>
                  cn(
                    // The active tab is marked by weight and an underline bar, not by colour alone.
                    '-mb-px flex h-10 items-center border-b-2 px-3 text-sm whitespace-nowrap transition-colors hover:text-foreground',
                    isActive ? 'border-foreground font-medium text-foreground' : 'border-transparent text-muted-foreground',
                  )
                }
              >
                {tab.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className="mt-6">
        <Outlet context={context} />
      </div>
      <CommandDialog command={action && command(action)} onClose={() => setAction(undefined)} />
    </>
  );
}