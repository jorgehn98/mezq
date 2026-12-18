import { pseudonymTermsRequest, type PseudonymTermsError, type PseudonymTermsView } from '@mezq/contracts/ai';
import { holdsAny, ORG_ADMINS, type CommandResponse } from '@mezq/contracts/orgs';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { EyeOff, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { EmptyState } from '~/components/empty-state';
import { Field, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { fill, plural, useLocale, useMessages, type Messages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { useOrganization } from './context.ts';
import { PageError } from './page-error.tsx';

type Change = { kind: 'add' | 'remove'; term: string };

/**
 * Why the server refused a new list, in words. The refusal names a term by its position only (in the
 * list as sent, or in the one read before, AI-D8): the administrator, who sees the list, gets the term
 * back from that position here.
 */
function refusalText(m: Messages, error: unknown, sent: readonly string[], previous: readonly string[]): string | undefined {
  const t = m.app.pseudonymTerms;
  if (!(error instanceof ApiError) || error.status !== 422) return undefined;
  const body = error.body as PseudonymTermsError | undefined;
  if (body?.error === 'reason_contains_term') {
    const term = (body.list === 'new' ? sent : previous)[body.position - 1];
    return term === undefined ? t.reasonNamesAnyTerm : fill(t.reasonNamesTerm, { term });
  }
  if (body?.error === 'invalid_terms') return t.issues[body.issues[0]?.code ?? 'duplicate'];
  return undefined;
}

/**
 * `/app/o/:slug/pseudonym-terms`: the organization's terms to pseudonymize before a generation
 * leaves Mezq (AI-D8, EVL-D7), for its administration only. Each addition or removal replaces the
 * whole list with a reason; the trail records how many and their fingerprint, never the terms.
 */
export default function PseudonymTerms() {
  const m = useMessages();
  const t = m.app.pseudonymTerms;
  const locale = useLocale();
  const org = useOrganization();
  const queryClient = useQueryClient();
  const allowed = holdsAny(org.roles, ORG_ADMINS);
  const url = `/api/orgs/${org.slug}/ai/pseudonym-terms`;
  const key = [...useAccountKey(), 'org', org.slug, 'ai', 'pseudonym-terms'];
  const list = useQuery({ queryKey: key, queryFn: () => api<PseudonymTermsView>(url), enabled: allowed, staleTime: 0 });
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string>();
  const [change, setChange] = useState<Change>();
  const [notice, setNotice] = useState<'added' | 'removed'>();
  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;
  if (list.isPending) return <ContentSkeleton />;
  if (list.error) return <PageError error={list.error} onRetry={() => void list.refetch()} />;
  const terms = list.data.terms;

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const term = draft.trim();
    const length = [...term].length;
    const problem = length === 0 ? t.termRequired : length < 3 ? t.issues.too_short : length > 200 ? t.issues.too_long : terms.some((x) => x.toLowerCase() === term.toLowerCase()) ? t.termDuplicate : undefined;
    setDraftError(problem);
    setNotice(undefined);
    if (problem) event.currentTarget.querySelector('input')?.focus();
    else setChange({ kind: 'add', term });
  }

  const next = change && (change.kind === 'add' ? [...terms, change.term] : terms.filter((x) => x !== change.term));
  const command: Command | undefined =
    change && next
      ? {
          title: fill(change.kind === 'add' ? t.addTitle : t.removeTitle, { term: change.term }),
          text: change.kind === 'add' ? t.addText : t.removeText,
          submit: change.kind === 'add' ? t.add : t.remove,
          destructive: change.kind === 'remove',
          reason: true,
          // Checked as the server checks it before asking.
          run: (reason) => api<CommandResponse>(url, { method: 'PUT', body: pseudonymTermsRequest.parse({ terms: next, reason }) }),
          onDone: () => {
            setNotice(change.kind === 'add' ? 'added' : 'removed');
            if (change.kind === 'add') setDraft('');
            void queryClient.invalidateQueries({ queryKey: key });
          },
          errorText: (error) => refusalText(m, error, next, terms),
        }
      : undefined;

  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <div className="mt-6 grid max-w-2xl gap-6">
        <p className="max-w-[38rem] text-sm text-muted-foreground">{t.note}</p>
        {notice && <FormMessage tone="success">{t[notice]}</FormMessage>}
        <form noValidate onSubmit={add} className="flex flex-wrap items-start gap-3">
          <div className="min-w-64 flex-1">
            <Field label={t.term} hint={t.termHint} error={draftError}>
              {(control) => <Input {...control} value={draft} maxLength={200} autoComplete="off" onChange={(e) => setDraft(e.target.value)} />}
            </Field>
          </div>
          <Button type="submit" variant="outline" className="sm:mt-6">
            <Plus aria-hidden data-icon="inline-start" />
            {t.add}
          </Button>
        </form>
        {terms.length === 0 ? (
          <EmptyState icon={EyeOff} title={t.emptyTitle} text={t.emptyText} />
        ) : (
          <section aria-labelledby="terms-title" className="grid gap-2">
            <h2 id="terms-title" className="text-sm font-semibold">
              {plural(locale, t.count, terms.length)}
            </h2>
            <ul aria-label={t.listLabel} className="divide-y rounded-lg border bg-card">
              {terms.map((term) => (
                <li key={term} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                  <span className="break-all">{term}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={fill(t.removeLabel, { term })}
                    title={fill(t.removeLabel, { term })}
                    onClick={() => {
                      setNotice(undefined);
                      setChange({ kind: 'remove', term });
                    }}
                  >
                    {t.remove}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <CommandDialog command={command} onClose={() => setChange(undefined)} />
    </>
  );
}
