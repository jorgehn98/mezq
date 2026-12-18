import { pseudonymTermsRequest, type PseudonymTermsError, type PseudonymTermsView } from '@mezq/contracts/ai';
import { holdsAny, ORG_ADMINS, type CommandResponse } from '@mezq/contracts/orgs';
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { EyeOff, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { EmptyState } from '~/components/empty-state';
import { Field, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { fill, plural, useLocale, useMessages, type Messages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, isAccessLost, isApiError } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { useOrganization } from './context.ts';
import { PageError } from './page-error.tsx';

type Change = { kind: 'add' | 'remove'; term: string };

/** The longest list and term the server takes (AI-D8): lengths in code points of the NFC form, as it judges them. */
const MAX_TERMS = 500;
const termLength = (term: string) => [...term.normalize('NFC')].length;

/**
 * Why the server refused a new list, in words. The refusal names a term by its position only (in the
 * list as sent, or in the one read before, AI-D8): the administrator, who sees the list, gets the term
 * back from that position here.
 */
function refusalText(m: Messages, error: unknown, sent: readonly string[], previous: readonly string[]): string | undefined {
  const t = m.app.pseudonymTerms;
  if (isApiError(error, 409) && error.code === 'terms_changed') return t.changed;
  if (!(error instanceof ApiError) || error.status !== 422) return undefined;
  const body = error.body as PseudonymTermsError | undefined;
  if (body?.error === 'reason_contains_term') {
    const term = (body.list === 'new' ? sent : previous)[body.position - 1];
    return term === undefined ? t.reasonNamesAnyTerm : fill(t.reasonNamesTerm, { term });
  }
  if (body?.error === 'invalid_terms') {
    const issue = body.issues[0];
    const term = issue && sent[issue.index];
    const text = t.issues[issue?.code ?? 'duplicate'];
    return term === undefined ? text : fill(t.invalidTerm, { term, issue: text });
  }
  return undefined;
}

/**
 * Once access to the terms is withdrawn (401, 403, 404, or a role that no longer reads them), nothing
 * of them stays in the cache, and the membership is read again so the page and the navigation follow
 * the new roles (CAS-D10, query-client.ts).
 */
export function dropTerms(client: QueryClient, termsKey: QueryKey, membershipKeys: readonly QueryKey[]) {
  client.removeQueries({ queryKey: termsKey });
  for (const key of membershipKeys) void client.invalidateQueries({ queryKey: key, exact: true });
}

/**
 * `/app/o/:slug/pseudonym-terms`: the organization's terms to pseudonymize before a generation
 * leaves Mezq (AI-D8, EVL-D7), for its administration only. Each addition or removal replaces the
 * whole list with a reason, over the list it was made on (its fingerprint: another change in between
 * is refused and the list read again); the trail records how many and their fingerprint, never the terms.
 */
export default function PseudonymTerms() {
  const m = useMessages();
  const t = m.app.pseudonymTerms;
  const locale = useLocale();
  const org = useOrganization();
  const queryClient = useQueryClient();
  const accountKey = useAccountKey();
  const allowed = holdsAny(org.roles, ORG_ADMINS);
  const url = `/api/orgs/${org.slug}/ai/pseudonym-terms`;
  const key = [...accountKey, 'org', org.slug, 'ai', 'pseudonym-terms'];
  // Never shown from the cache: a visit reads the list again, authorized, before showing anything
  // (no gcTime, and dropped on leaving below), so a role lost meanwhile never shows the old list.
  const list = useQuery({ queryKey: key, queryFn: () => api<PseudonymTermsView>(url), enabled: allowed, staleTime: 0, gcTime: 0 });
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string>();
  const [change, setChange] = useState<Change>();
  const [notice, setNotice] = useState<'added' | 'removed'>();
  const membership = [
    [...accountKey, 'org', org.slug],
    [...accountKey, 'orgs'],
  ];
  const drop = () => {
    setChange(undefined);
    setDraft('');
    setDraftError(undefined);
    setNotice(undefined);
    dropTerms(queryClient, key, membership);
  };
  // A role that no longer reads the terms (read again by any page): nothing of them stays cached. A
  // read refused for access (the query client already dropped its data): the membership is read again.
  // The keys are rebuilt from their parts: an account's key is a new array on every render.
  const [, accountId] = accountKey;
  const slug = org.slug;
  const refused = isAccessLost(list.error);
  useEffect(() => {
    if (!allowed) queryClient.removeQueries({ queryKey: ['as', accountId, 'org', slug, 'ai', 'pseudonym-terms'] });
  }, [allowed, queryClient, accountId, slug]);
  useEffect(() => () => queryClient.removeQueries({ queryKey: ['as', accountId, 'org', slug, 'ai', 'pseudonym-terms'] }), [queryClient, accountId, slug]);
  useEffect(() => {
    if (refused) for (const k of [['as', accountId, 'org', slug], ['as', accountId, 'orgs']]) void queryClient.invalidateQueries({ queryKey: k, exact: true });
  }, [refused, queryClient, accountId, slug]);

  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;
  if (list.isPending) return <ContentSkeleton />;
  if (!list.data) return <PageError error={list.error} onRetry={() => void list.refetch()} />;
  const { terms, sha256 } = list.data;

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const term = draft.trim();
    const length = termLength(term);
    const problem =
      length === 0
        ? t.termRequired
        : length < 3
          ? t.issues.too_short
          : length > 200
            ? t.issues.too_long
            : terms.length >= MAX_TERMS
              ? t.issues.too_many
              : terms.some((x) => x.toLowerCase() === term.toLowerCase())
                ? t.termDuplicate
                : undefined;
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
          run: async (reason) => {
            try {
              // Checked as the server checks it before asking, over the list as read (its fingerprint).
              return await api<CommandResponse>(url, { method: 'PUT', body: pseudonymTermsRequest.parse({ terms: next, reason, expectedSha256: sha256 }) });
            } catch (error) {
              if (isAccessLost(error)) drop();
              // Someone else changed the list: it is read again, and the dialog says so over the new one.
              else if (isApiError(error, 409)) void queryClient.invalidateQueries({ queryKey: key });
              throw error;
            }
          },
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
              {(control) => <Input {...control} value={draft} autoComplete="off" onChange={(e) => setDraft(e.target.value)} />}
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
