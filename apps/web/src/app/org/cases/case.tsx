import { CASE_READERS, type CaseState, type CaseTransitionRequest } from '@mezq/contracts/cases';
import { holdsAny, type CommandResponse } from '@mezq/contracts/orgs';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';
import { use, useCallback, useState } from 'react';
import { Link, NavLink, Outlet, useParams } from 'react-router';
import { FormMessage } from '~/components/field';
import { endsEditing } from './commands.ts';
import { DiscardConfirm } from './discard-confirm.tsx';
import { PageHeader } from '~/components/page-header';
import { buttonVariants } from '~/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '~/components/ui/dropdown-menu';
import { fill, useMessages } from '~/i18n';
import { cn } from '~/lib/utils';
import { useAccount, useAccountKey } from '../../account.ts';
import { api, ApiError, isApiError } from '../../api.ts';
import { UnsavedChangesContext } from '../../unsaved.ts';
import { CommandDialog, type Command } from '../../command-dialog.tsx';
import { useOrganization } from '../context.ts';
import { RefreshFailed } from '../../load-error.tsx';
import { PageError, ReadPending } from '../page-error.tsx';
import { AssignmentFields, useAssignment } from './assignment.tsx';
import { caseBase, readCase, type CaseContext } from './data.ts';
import { CaseStateBadge } from './state-badge.tsx';

type Action = 'reopen' | 'reopenApproved' | 'withdraw' | 'reassign';

/**
 * `/app/o/:slug/cases/:caseId`: one case, its header and the commands the API says the user may run
 * (reopen, withdraw, reassign, each with a reason), over its content, AI evaluation, QA review, history and audit trail.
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
    // The editor learns that someone saved when it saves or submits (409), never mid-edit.
    refetchOnWindowFocus: false,
  });
  const [action, setAction] = useState<Action>();
  // Kept as a choice of text, so it follows a change of language; shown only while the case is at
  // the revision and state it was about.
  // Reopening an approved review makes a new head: its notice is about the state it left, whatever the head.
  const [notice, setNotice] = useState<{ kind: 'reopened' | 'reopenedApproved' | 'withdrawn' | 'reassigned' | 'reassignUnchanged'; headId: string | null; state: string }>();
  // What the dialog showed when it opened: the command names it, and is refused if the case has moved on since (CAS-D3).
  const [seen, setSeen] = useState<{ headId: string; state: CaseState }>();
  const assignment = useAssignment(org.slug, detail.data, action === 'reassign');
  const me = useAccount();
  // A command that ends the user's editing asks, in its dialog, to discard what the editor has not saved.
  const unsaved = use(UnsavedChangesContext);
  const [discard, setDiscard] = useState({ checked: false, invalid: false });
  const { refetch } = detail;
  const refresh = useCallback(async () => {
    const read = await refetch();
    return read.status === 'success' ? read.data : undefined;
  }, [refetch]);
  const clearNotice = useCallback(() => setNotice(undefined), []);

  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;
  // A refusal that withdraws access (401, 403, 404) drops the case from the cache (query-client.ts):
  // the page shows why, and a later transient failure shows nothing of it. A transient failure of a
  // refresh (network, 5xx) keeps the case, and the editor's draft, on screen.
  if (!detail.data) return <ReadPending query={detail} resource="case" />;
  const c = detail.data;
  const base = caseBase(org.slug, c.id);
  const refreshAll = () => queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases'] });
  const open = (a: Action) => {
    setNotice(undefined);
    setDiscard({ checked: false, invalid: false });
    setSeen({ headId: c.head.id, state: c.state });
    setAction(a);
  };
  // A refusal that says the case is not as the dialog showed it reads it again: it is there once the dialog closes.
  const sent = async (request: Promise<CommandResponse>) => {
    try {
      return await request;
    } catch (error) {
      if (isApiError(error, 409)) void refreshAll();
      throw error;
    }
  };
  const moved = {
    outdated: (error: unknown) => isApiError(error, 409),
    errorText: (error: unknown) => (isApiError(error, 409) ? (t.actions.changed as Record<string, string>)[error.code] : undefined),
  };
  const transition = (path: 'reopen' | 'withdraw', reason: string) =>
    sent(api<CommandResponse>(`${base}/${path}`, { method: 'POST', body: { expectedHeadRevisionId: seen?.headId ?? c.head.id, expectedState: seen?.state ?? c.state, reason } satisfies CaseTransitionRequest }));
  const context: CaseContext = {
    org,
    detail: c,
    refresh,
    clearNotice,
    reassign: c.permissions.reassign
      ? () => {
          open('reassign');
        }
      : undefined,
  };
  // About the head the command acted on and the state it left, not whatever is read next.
  const notify = (kind: NonNullable<typeof notice>['kind'], state: string) => {
    // Confirmed in the command's dialog: it is not kept in sight, as what another session leaves behind is.
    discarded.forEach((what) => unsaved.discard(what));
    setNotice({ kind, headId: kind === 'reopenedApproved' ? null : c.head.id, state });
    void refreshAll();
  };
  // The unsaved changes the command would discard (endsEditing). Nobody edits an approved review's case.
  const who = { me: me.id, createdBy: c.createdBy.userId, reviewer: assignment.values.reviewer, approver: assignment.values.approver };
  const discarded = action === undefined || action === 'reopenApproved' ? [] : (['content', 'decisions'] as const).filter((what) => unsaved.has(what) && endsEditing(action, what, who));
  const discards = discarded.length > 0;
  const discardText = { withdraw: t.actions.discardWithdraw, reopen: t.actions.discardReopen, reassign: t.actions.discardReassign };
  const discardBox = discards ? <DiscardConfirm text={discardText[action as keyof typeof discardText]} value={discard} onChange={setDiscard} /> : undefined;
  const discardOk = () => {
    setDiscard({ ...discard, invalid: discards && !discard.checked });
    return !discards || discard.checked;
  };
  const shownNotice = notice && (notice.headId === null || notice.headId === c.head.id) && notice.state === c.state ? notice.kind : undefined;

  function command(a: Action): Command {
    const reference = c.reference;
    if (a === 'reassign') {
      return {
        title: fill(t.actions.reassignTitle, { reference }),
        text: t.actions.reassignText,
        submit: t.actions.reassign,
        reason: true,
        extra: (
          <>
            <AssignmentFields state={assignment} />
            {discardBox}
          </>
        ),
        valid: () => [assignment.valid(), discardOk()].every(Boolean),
        run: (reason) => sent(api<CommandResponse>(`${base}/assignment`, { method: 'POST', body: { ...assignment.body(), reason } })),
        ...moved,
        onDone: (result) => notify((result as CommandResponse).status === 'unchanged' ? 'reassignUnchanged' : 'reassigned', c.state),
      };
    }
    if (a === 'reopenApproved') {
      // The same command as «Reopen» (CAS-D12): from an approved QA review it makes revision n + 1.
      return {
        title: fill(t.actions.reopenApprovedTitle, { reference }),
        text: t.actions.reopenApprovedText,
        submit: t.actions.reopenApproved,
        reason: true,
        run: (reason) => transition('reopen', reason),
        ...moved,
        onDone: () => notify('reopenedApproved', 'draft'),
      };
    }
    return {
      title: fill(a === 'reopen' ? t.actions.reopenTitle : t.actions.withdrawTitle, { reference }),
      text: a === 'withdraw' ? t.actions.withdrawText : seen?.state === 'evaluated' ? t.actions.reopenEvaluatedText : t.actions.reopenText,
      submit: a === 'reopen' ? t.actions.reopen : t.actions.withdraw,
      destructive: a === 'withdraw',
      reason: true,
      run: (reason) => transition(a, reason),
      ...moved,
      extra: discardBox,
      valid: discardOk,
      onDone: () => notify(a === 'reopen' ? 'reopened' : 'withdrawn', a === 'reopen' ? 'draft' : 'withdrawn'),
    };
  }

  const p = c.permissions;
  const actions: Action[] = [...(p.reopen ? (['reopen'] as const) : []), ...(p.reopenApproved ? (['reopenApproved'] as const) : []), ...(p.reassign ? (['reassign'] as const) : []), ...(p.withdraw ? (['withdraw'] as const) : [])];
  const tabs = [
    { to: '', label: t.tabs.content, end: true },
    { to: 'evaluation', label: t.tabs.evaluation },
    { to: 'review', label: t.tabs.review },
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
                      open(a);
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
      {detail.error && (
        <div className="mt-4">
          <RefreshFailed query={detail} />
        </div>
      )}
      {shownNotice && (
        <div className="mt-4">
          <FormMessage tone="success">{t.actions[shownNotice]}</FormMessage>
        </div>
      )}
      {/* The rule is the list's own border, so the active tab's bar (-mb-px) overlaps it inside the
          list instead of overflowing the nav: it scrolls sideways on narrow screens, never up and down. */}
      <nav aria-label={t.tabs.label} className="mt-6 overflow-x-auto">
        <ul className="flex min-w-max gap-1 border-b">
          {tabs.map((tab) => (
            <li key={tab.label}>
              <NavLink
                to={tab.to ? `/app/o/${org.slug}/cases/${c.id}/${tab.to}` : `/app/o/${org.slug}/cases/${c.id}`}
                end={tab.end}
                className={({ isActive }) =>
                  cn(
                    // The active tab is marked by weight and an underline bar, not by colour alone.
                    '-mb-px flex h-10 items-center border-b-2 px-3 text-sm whitespace-nowrap transition-colors hover:text-foreground',
                    isActive ? 'border-foreground font-medium text-foreground' : 'border-transparent text-muted-foreground forced-colors:border-[Canvas]',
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