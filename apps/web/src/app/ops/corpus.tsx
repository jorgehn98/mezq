import { usdAmount, type AiBudgetView } from '@mezq/contracts/ai';
import {
  buildReleaseRequest,
  changeDatesRequest,
  CORPUS_ANCHOR_PROFILES,
  CORPUS_LANGUAGES,
  createSourceRequest,
  createVersionRequest,
  LICENCE_OF,
  PUBLISHERS,
  type CorpusAlert,
  type CorpusAnchorProfile,
  type CorpusLanguage,
  type CorpusReleases,
  type CorpusSources,
  type CorpusSourceView,
  type CorpusVersionView,
  type Publisher,
  type ReadyVersion,
} from '@mezq/contracts/corpus';
import type { VersionState } from '@mezq/contracts/documents';
import type { CommandResponse } from '@mezq/contracts/orgs';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Library } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, plural, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, isApiError, query, upload } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { errorText } from '../errors.ts';
import { formatBytes, formatDateTime, formatUsd } from '../format.ts';
import { validate } from '../forms.ts';
import { LoadError, RefreshFailed } from '../load-error.tsx';
import { LoadMore } from '../load-more.tsx';
import { ReadPending } from '../org/page-error.tsx';
import { reasonTone, versionReason } from '../org/version-reason.ts';
import { canUpload, isMoving, regulatoryBadge, releaseBadge, versionBadge } from './corpus-status.ts';

const BASE = '/api/ops/corpus';
const PAGE = 20;
const empty = (value: string) => (value.trim() === '' ? null : value.trim());

type Notice = 'sourceCreated' | 'versionCreated' | 'uploaded' | 'retried' | 'datesChanged' | 'datesUnchanged' | 'releaseCreated' | 'budgetChanged';
type Pending = { kind: 'addVersion'; source: CorpusSourceView } | { kind: 'changeDates'; source: CorpusSourceView; version: CorpusVersionView } | { kind: 'build' };
type VersionDraft = { edition: string; language: CorpusLanguage; url: string; newRevision: boolean };
const NEW_VERSION: VersionDraft = { edition: '', language: 'en', url: '', newRevision: false };

/** Date fields of a version, as typed: a draft has none. */
interface DatesDraft {
  draft: boolean;
  effectiveFrom: string;
  effectiveTo: string;
}
const NO_DATES: DatesDraft = { draft: false, effectiveFrom: '', effectiveTo: '' };
const draftOf = (v: CorpusVersionView): DatesDraft => ({ draft: v.draft, effectiveFrom: v.effectiveFrom ?? '', effectiveTo: v.effectiveTo ?? '' });
const datesOf = (d: DatesDraft) => ({ draft: d.draft, effectiveFrom: d.draft ? null : empty(d.effectiveFrom), effectiveTo: d.draft ? null : empty(d.effectiveTo) });

/** A PDF this page is sending, or why its last attempt failed. */
interface Upload {
  sending?: string;
  error?: unknown;
}

function DateFields({ value, onChange, invalid }: { value: DatesDraft; onChange: (next: DatesDraft) => void; invalid: ReadonlySet<string> }) {
  const t = useMessages().corpus;
  return (
    <div className="grid gap-4">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 accent-primary" checked={value.draft} onChange={(e) => onChange({ ...value, draft: e.target.checked })} />
        {t.draft}
      </label>
      {!value.draft && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t.effectiveFrom} hint={t.dateHint} error={invalid.has('effectiveFrom') ? t.invalidDates : undefined}>
            {(c) => <Input {...c} className="font-mono" inputMode="numeric" placeholder="2026-01-31" value={value.effectiveFrom} onChange={(e) => onChange({ ...value, effectiveFrom: e.target.value })} />}
          </Field>
          <Field label={t.effectiveTo} error={invalid.has('effectiveTo') ? t.invalidDay : undefined}>
            {(c) => <Input {...c} className="font-mono" inputMode="numeric" value={value.effectiveTo} onChange={(e) => onChange({ ...value, effectiveTo: e.target.value })} />}
          </Field>
        </div>
      )}
    </div>
  );
}

/**
 * `/app/corpus`: the operator's console of the regulatory corpus (CRP-D1). What needs attention first
 * (an outdated active release, CRP-D5), the form for a new source, the platform's AI budget, then
 * releases and sources a page at a time; every field is checked with the contract's schema before
 * asking, and the API's refusal is shown in place.
 */
export default function CorpusConsole() {
  const m = useMessages();
  const t = m.corpus;
  const locale = useLocale();
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const key = [...accountKey, 'ops', 'corpus'];
  const sources = useInfiniteQuery({
    queryKey: [...key, 'sources'],
    // Always a poll: this read repeats by itself, so it never counts as activity (IDN-D4), as the library's.
    queryFn: ({ pageParam }) => api<CorpusSources>(`${BASE}/sources${query({ cursor: pageParam, limit: PAGE })}`, { poll: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Read again while a version moves through the pipeline.
    // A reservation nobody will finish (an expired `receiving`) is not waited for.
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some((s) => s.versions.some((v) => isMoving(v, Date.now())))) ? 2000 : false),
  });
  const releases = useInfiniteQuery({
    queryKey: [...key, 'releases'],
    queryFn: ({ pageParam }) => api<CorpusReleases>(`${BASE}/releases${query({ cursor: pageParam, limit: PAGE })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const alerts = useQuery({ queryKey: [...key, 'alerts'], queryFn: () => api<{ items: CorpusAlert[] }>(`${BASE}/alerts`), staleTime: 0 });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: key });
  // Kept as choices, not texts, so they follow a change of language.
  const [notice, setNotice] = useState<Notice>();
  const [pending, setPending] = useState<Pending>();
  const [versionForm, setVersionForm] = useState(NEW_VERSION);
  const [dates, setDates] = useState(NO_DATES);
  const [picked, setPicked] = useState(new Set<string>());
  const [asOf, setAsOf] = useState('');
  const [dialogInvalid, setDialogInvalid] = useState(new Set<string>());
  const ready = useQuery({ queryKey: [...key, 'ready'], queryFn: () => api<{ items: ReadyVersion[] }>(`${BASE}/ready-versions`), enabled: pending?.kind === 'build', staleTime: 0 });
  const done = (text: Notice) => () => {
    setNotice(text);
    refresh();
  };

  const [form, setForm] = useState<{ code: string; title: string; publisher: Publisher; attribution: string; anchorProfile: CorpusAnchorProfile }>({
    code: '',
    title: '',
    publisher: 'european-commission',
    attribution: '',
    anchorProfile: 'eudralex-numbered',
  });
  const [invalid, setInvalid] = useState(new Set<string>());
  const create = useMutation({
    mutationFn: (body: unknown) => api<{ id: string }>(`${BASE}/sources`, { method: 'POST', body }),
    onSuccess: () => {
      setForm({ ...form, code: '', title: '', attribution: '' });
      done('sourceCreated')();
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validate(createSourceRequest, { ...form, licence: LICENCE_OF[form.publisher] });
    setInvalid(checked.ok ? new Set() : checked.fields);
    if (checked.ok) create.mutate(checked.data);
    else focusFirstInvalid(event.currentTarget);
  }

  const versionBody = () => ({ ...versionForm, url: versionForm.url.trim(), ...datesOf(dates) });
  const releaseBody = () => ({ versionIds: [...picked], ...(empty(asOf) ? { asOf: empty(asOf) } : {}) });
  /** Checks the dialog's fields with the contract's schema, marking the ones that fail. */
  const check = (schema: Parameters<typeof validate>[0], values: unknown) => () => {
    const checked = validate(schema, values);
    setDialogInvalid(checked.ok ? new Set() : checked.fields);
    return checked.ok;
  };

  // Built on every render from what is pending and the dialog's fields, so its texts follow the language.
  function commandFor(p: Pending): Command {
    if (p.kind === 'addVersion') {
      return {
        title: fill(t.addVersionTitle, { name: p.source.title }),
        text: t.addVersionText,
        submit: t.addVersion,
        reason: false,
        extra: <VersionFields value={versionForm} onChange={setVersionForm} dates={dates} onDates={setDates} invalid={dialogInvalid} />,
        valid: check(createVersionRequest, versionBody()),
        run: () => api(`${BASE}/sources/${p.source.id}/versions`, { method: 'POST', body: versionBody() }),
        onDone: done('versionCreated'),
      };
    }
    if (p.kind === 'changeDates') {
      return {
        title: fill(t.changeDatesTitle, { name: `${p.source.title} · ${p.version.edition}` }),
        text: t.changeDatesText,
        submit: t.changeDates,
        reason: true,
        extra: <DateFields value={dates} onChange={setDates} invalid={dialogInvalid} />,
        // The reason has its own check in the dialog.
        valid: check(changeDatesRequest, { ...datesOf(dates), reason: 'x' }),
        run: (reason) => api<CommandResponse>(`${BASE}/versions/${p.version.id}/dates`, { method: 'POST', body: { ...datesOf(dates), reason } }),
        onDone: (result) => done((result as CommandResponse).status === 'unchanged' ? 'datesUnchanged' : 'datesChanged')(),
      };
    }
    return {
      title: t.buildReleaseTitle,
      text: t.buildReleaseText,
      submit: t.buildRelease,
      reason: false,
      extra: <ReleasePicker ready={ready} picked={picked} onPicked={setPicked} asOf={asOf} onAsOf={setAsOf} invalid={dialogInvalid} />,
      valid: check(buildReleaseRequest, releaseBody()),
      run: () => api<{ id: string }>(`${BASE}/releases`, { method: 'POST', body: releaseBody() }),
      onDone: done('releaseCreated'),
    };
  }

  function open(p: Pending) {
    setVersionForm(NEW_VERSION);
    setDates(p.kind === 'changeDates' ? draftOf(p.version) : NO_DATES);
    setPicked(new Set());
    setAsOf('');
    setDialogInvalid(new Set());
    setPending(p);
  }

  // By version and here, not in its row: a refresh of the list replaces the row's button while the PDF
  // travels, and the reason of a failure would go with it.
  const [uploads, setUploads] = useState<Record<string, Upload>>({});
  async function send(version: CorpusVersionView, file: File) {
    const set = (state: Upload) => setUploads((all) => ({ ...all, [version.id]: state }));
    set({ sending: file.name });
    try {
      await upload(`${BASE}/versions/${version.id}/file?fileName=${encodeURIComponent(file.name)}`, file, () => undefined);
      set({});
      done('uploaded')();
    } catch (error) {
      set({ error });
    }
  }

  const retry = useMutation({ mutationFn: (id: string) => api(`${BASE}/versions/${id}/retry`, { method: 'POST', body: {} }), onSuccess: done('retried') });
  const sourceItems = sources.data?.pages.flatMap((p) => p.items) ?? [];
  const releaseItems = releases.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          <Button variant="outline" onClick={() => open({ kind: 'build' })}>
            {t.buildRelease}
          </Button>
        }
      />
      <div className="mt-6 grid gap-3">
        {notice && <FormMessage tone="success">{notice === 'budgetChanged' ? m.ops.budgetChanged : t[notice]}</FormMessage>}
        {retry.error && <FormMessage tone="error">{errorText(m, retry.error)}</FormMessage>}
      </div>

      {alerts.error && (
        <div className="mt-6">
          <LoadError text={t.alertsFailed} onRetry={() => void alerts.refetch()} />
        </div>
      )}
      {(alerts.data?.items.length ?? 0) > 0 && (
        <section aria-labelledby="alerts" className="mt-6 grid gap-3">
          <h2 id="alerts" className="text-base font-semibold">
            {t.alertsTitle}
          </h2>
          {alerts.data?.items.map((a) => (
            <div key={a.releaseId} role="status" className="rounded-md border border-warning-border bg-warning-surface px-4 py-3 text-sm text-warning">
              <p>{fill(t.alertOutdated, { number: a.number, items: a.items })}</p>
              {a.conflict && <p className="mt-1">{t.alertConflicts[a.conflict]}</p>}
              {a.draftReleaseId && (
                <Link to={`/app/corpus/releases/${a.draftReleaseId}`} className="mt-1 inline-block text-link underline underline-offset-4">
                  {t.alertDraft}
                </Link>
              )}
            </div>
          ))}
        </section>
      )}

      <section aria-labelledby="new-source" className="mt-8 rounded-lg border bg-card p-5 sm:p-6">
        <h2 id="new-source" className="text-base font-semibold">
          {t.newSource}
        </h2>
        <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.newSourceText}</p>
        <Form pending={create.isPending} onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
          {create.error && <FormMessage tone="error">{errorText(m, create.error)}</FormMessage>}
          <Field label={t.code} hint={t.codeHint} error={invalid.has('code') ? t.invalidField : undefined}>
            {(c) => <Input {...c} className="font-mono" autoCapitalize="none" spellCheck={false} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />}
          </Field>
          <Field label={t.sourceTitle} error={invalid.has('title') ? t.invalidField : undefined}>
            {(c) => <Input {...c} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />}
          </Field>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label={t.publisher}>
              {(c) => (
                <NativeSelect {...c} value={form.publisher} onChange={(e) => setForm({ ...form, publisher: e.target.value as Publisher })}>
                  {PUBLISHERS.map((p) => (
                    <option key={p} value={p}>
                      {t.publishers[p]}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </Field>
            <div className="grid content-start gap-1.5">
              <span className="text-sm font-medium">{t.licence}</span>
              <span className="flex h-9 items-center text-sm text-muted-foreground">{t.licences[LICENCE_OF[form.publisher]]}</span>
            </div>
          </div>
          <Field label={t.attribution} hint={t.attributionHint} error={invalid.has('attribution') ? t.invalidField : undefined}>
            {(c) => <Input {...c} value={form.attribution} onChange={(e) => setForm({ ...form, attribution: e.target.value })} />}
          </Field>
          <Field label={t.anchorProfile}>
            {(c) => (
              <NativeSelect {...c} className="w-72" value={form.anchorProfile} onChange={(e) => setForm({ ...form, anchorProfile: e.target.value as CorpusAnchorProfile })}>
                {CORPUS_ANCHOR_PROFILES.map((p) => (
                  <option key={p} value={p}>
                    {t.profiles[p]}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Button type="submit" className="justify-self-start">
            {t.createSource}
          </Button>
        </Form>
      </section>

      <PlatformBudget onChanged={() => setNotice('budgetChanged')} />

      <section aria-labelledby="releases" className="mt-8 grid gap-4">
        <h2 id="releases" className="text-base font-semibold">
          {t.releasesTitle}
        </h2>
        <RefreshFailed query={releases} />
        {!releases.data ? (
          <ReadPending section query={releases} />
        ) : releaseItems.length === 0 ? (
          <p className="rounded-lg border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">
            {t.noReleasesTitle}. {t.noReleasesText}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.releaseColumn}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.status}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.asOf}</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">{t.items}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.origin}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.manifest}</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">{t.created}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {releaseItems.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-3">
                      <Link to={`/app/corpus/releases/${r.id}`} className="font-medium text-link underline-offset-4 hover:underline">
                        {fill(t.release, { number: r.number })}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <span className="flex flex-wrap gap-1.5">
                        <Badge variant={releaseBadge(r.status)}>{t.statuses[r.status]}</Badge>
                        {r.outdated && <Badge variant="warning">{t.outdatedBadge}</Badge>}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">{r.asOf}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{r.items}</td>
                    <td className="px-4 py-3 text-muted-foreground">{t.origins[r.origin]}</td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground" title={r.manifestSha256}>
                      {r.manifestSha256.slice(0, 12)}…
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatDateTime(locale, r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {releases.data && <LoadMore query={releases} shown={releaseItems.length} total={releases.data.pages[0]?.total ?? 0} />}
      </section>

      <section aria-labelledby="sources" className="mt-10 grid gap-4">
        <div>
          <h2 id="sources" className="text-base font-semibold">
            {t.sourcesTitle}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t.sourcesNote}</p>
        </div>
        <RefreshFailed query={sources} />
        {!sources.data ? (
          <ReadPending section query={sources} />
        ) : sourceItems.length === 0 ? (
          <EmptyState icon={Library} title={t.noSourcesTitle} text={t.noSourcesText} />
        ) : (
          sourceItems.map((source) => (
            <SourcePanel
              key={source.id}
              source={source}
              onAddVersion={() => open({ kind: 'addVersion', source })}
              onChangeDates={(version) => open({ kind: 'changeDates', source, version })}
              onRetry={(v) => retry.mutate(v.id)}
              uploads={uploads}
              onUpload={(v, file) => void send(v, file)}
            />
          ))
        )}
        {sources.data && <LoadMore query={sources} shown={sourceItems.length} total={sources.data.pages[0]?.total ?? 0} />}
      </section>
      <CommandDialog command={pending && commandFor(pending)} onClose={() => setPending(undefined)} />
    </>
  );
}

function SourcePanel({
  source,
  onAddVersion,
  onChangeDates,
  onRetry,
  uploads,
  onUpload,
}: {
  source: CorpusSourceView;
  onAddVersion: () => void;
  onChangeDates: (v: CorpusVersionView) => void;
  onRetry: (v: CorpusVersionView) => void;
  uploads: Readonly<Record<string, Upload>>;
  onUpload: (v: CorpusVersionView, file: File) => void;
}) {
  const m = useMessages();
  const t = m.corpus;
  const locale = useLocale();
  const headingId = `source-${source.id}`;
  // The clock an upload's reservation is compared with, moved on every half minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <section aria-labelledby={headingId} className="min-w-0 rounded-lg border bg-card">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b px-4 py-3">
        <div>
          <h3 id={headingId} className="font-medium">
            {source.title}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            <span className="font-mono">{source.code}</span> · {t.publishers[source.publisher]} · {t.licences[source.licence]} · {t.profiles[source.anchorProfile]}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={onAddVersion} aria-label={`${t.addVersion}: ${source.title}`}>
          {t.addVersion}
        </Button>
      </header>
      {source.versions.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">{t.noVersions}</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">{t.version}</th>
                <th scope="col" className="px-4 py-2 font-medium">{t.state}</th>
                <th scope="col" className="px-4 py-2 font-medium">{t.stateToday}</th>
                <th scope="col" className="px-4 py-2 font-medium">{t.file}</th>
                <th scope="col" className="px-4 py-2 font-medium">
                  <span className="sr-only">{m.app.actions}</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {source.versions.map((v) => {
                const failed = v.fileName ? undefined : uploads[v.id]?.error;
                const reason = versionReason(m, { ...v, state: v.state as VersionState });
                return (
                  <tr key={v.id} className="align-top">
                    <td className="px-4 py-3">
                      <span className="font-medium">{v.edition}</span>
                      {v.revision > 1 && <span className="ml-1.5 text-xs text-muted-foreground">{fill(t.revision, { number: v.revision })}</span>}
                      <span className="block text-xs text-muted-foreground">
                        {t.languages[v.language]} ·{' '}
                        {v.draft ? (
                          t.regulatory.draft
                        ) : (
                          <>
                            <span className="font-mono">{v.effectiveFrom}</span> → {v.effectiveTo ? <span className="font-mono">{v.effectiveTo}</span> : t.noEnd}
                          </>
                        )}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={versionBadge(v.state)}>{t.states[v.state]}</Badge>
                      {reason && <p className={`mt-1 max-w-xs text-xs ${reasonTone(v.state as VersionState)}`}>{reason}</p>}
                      {v.chunks !== null && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {plural(locale, t.chunks, v.chunks)}
                          {v.pagesWithoutText ? ` · ${plural(locale, t.gaps, v.pagesWithoutText)}` : ''}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={regulatoryBadge(v.stateToday)}>{t.regulatory[v.stateToday]}</Badge>
                    </td>
                    <td className="px-4 py-3">
                      {v.fileName ? (
                        <>
                          <span className="block max-w-56 truncate" title={v.fileName}>
                            {v.fileName}
                          </span>
                          <span className="block font-mono text-xs text-muted-foreground" title={v.sha256 ?? undefined}>
                            {formatBytes(locale, v.sizeBytes ?? 0)} · {v.sha256?.slice(0, 12)}…
                          </span>
                        </>
                      ) : canUpload(v, now) ? (
                        <>
                          {v.state === 'receiving' && <p className="mb-1 max-w-56 text-xs text-warning">{t.receptionExpired}</p>}
                          <UploadButton name={`${source.title} · ${v.edition}`} again={v.state === 'receiving'} sending={uploads[v.id]?.sending} onFile={(file) => onUpload(v, file)} />
                        </>
                      ) : v.state === 'receiving' && v.receivingUntil ? (
                        <p className="max-w-56 text-xs text-muted-foreground">{fill(t.receivingUntil, { time: formatDateTime(locale, v.receivingUntil) })}</p>
                      ) : null}
                      {failed !== undefined && (
                        <p role="alert" className="mt-1 max-w-56 text-xs text-danger">
                          {isApiError(failed) && failed.code === 'uploads_busy' ? t.uploadBusy : errorText(m, failed)}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap justify-end gap-2">
                        {v.retryable && (
                          <Button variant="outline" size="sm" onClick={() => onRetry(v)}>
                            {t.retry}
                          </Button>
                        )}
                        <Button variant="ghost" size="sm" onClick={() => onChangeDates(v)} aria-label={`${t.changeDates}: ${source.title} · ${v.edition}`}>
                          {t.changeDates}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The PDF of a version waiting for it: chosen on the machine, sent as it is (CRP-D3). */
function UploadButton({ name, again, sending, onFile }: { name: string; again: boolean; sending: string | undefined; onFile: (file: File) => void }) {
  const t = useMessages().corpus;
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="grid gap-1">
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        className="sr-only"
        tabIndex={-1}
        aria-label={fill(t.uploadPdfOf, { name })}
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Emptied, so the same file can be chosen again after a failure.
          e.target.value = '';
          if (file) onFile(file);
        }}
      />
      <Button variant="outline" size="sm" className="justify-self-start" disabled={sending !== undefined} onClick={() => input.current?.click()}>
        {sending ? fill(t.uploading, { name: sending }) : again ? t.uploadAgain : t.uploadPdf}
      </Button>
    </div>
  );
}

function VersionFields({
  value,
  onChange,
  dates,
  onDates,
  invalid,
}: {
  value: VersionDraft;
  onChange: (v: VersionDraft) => void;
  dates: DatesDraft;
  onDates: (d: DatesDraft) => void;
  invalid: ReadonlySet<string>;
}) {
  const t = useMessages().corpus;
  return (
    <div className="grid gap-4">
      <Field label={t.edition} error={invalid.has('edition') ? t.invalidField : undefined}>
        {(c) => <Input {...c} value={value.edition} onChange={(e) => onChange({ ...value, edition: e.target.value })} />}
      </Field>
      <Field label={t.language}>
        {(c) => (
          <NativeSelect {...c} className="w-48" value={value.language} onChange={(e) => onChange({ ...value, language: e.target.value as CorpusLanguage })}>
            {CORPUS_LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {t.languages[l]}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t.url} hint={t.urlHint} error={invalid.has('url') ? t.invalidUrl : undefined}>
        {(c) => <Input {...c} type="url" className="font-mono" spellCheck={false} value={value.url} onChange={(e) => onChange({ ...value, url: e.target.value })} />}
      </Field>
      <DateFields value={dates} onChange={onDates} invalid={invalid} />
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={value.newRevision} onChange={(e) => onChange({ ...value, newRevision: e.target.checked })} />
        <span>
          {t.newRevision}
          <span className="block text-xs text-muted-foreground">{t.newRevisionHint}</span>
        </span>
      </label>
    </div>
  );
}

function ReleasePicker({
  ready,
  picked,
  onPicked,
  asOf,
  onAsOf,
  invalid,
}: {
  ready: Pick<UseQueryResult<{ items: ReadyVersion[] }>, 'data' | 'error' | 'refetch'>;
  picked: ReadonlySet<string>;
  onPicked: (ids: Set<string>) => void;
  asOf: string;
  onAsOf: (day: string) => void;
  invalid: ReadonlySet<string>;
}) {
  const m = useMessages();
  const t = m.corpus;
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    onPicked(next);
  };
  return (
    <div className="grid gap-4">
      <fieldset className="grid gap-2" aria-describedby={invalid.has('versionIds') ? 'versions-error' : undefined}>
        <legend className="mb-1 text-sm font-medium">{t.pickVersions}</legend>
        {ready.error ? (
          <LoadError text={t.readyFailed} onRetry={() => void ready.refetch()} />
        ) : !ready.data ? (
          <p role="status" className="text-sm text-muted-foreground">
            {m.common.loading}
          </p>
        ) : (
          ready.data.items.length === 0 && <p className="text-sm text-muted-foreground">{t.noReady}</p>
        )}
        <div className="grid max-h-64 gap-2 overflow-y-auto">
          {ready.data?.items.map((v) => (
            <label key={v.id} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={picked.has(v.id)} onChange={(e) => toggle(v.id, e.target.checked)} />
              <span>
                {v.sourceTitle} · {v.edition} · {t.languages[v.language]}
                {v.revision > 1 ? ` · ${fill(t.revision, { number: v.revision })}` : ''}
                <span className="block font-mono text-xs text-muted-foreground">
                  {v.sourceCode} · {t.regulatory[v.stateToday]}
                </span>
              </span>
            </label>
          ))}
        </div>
        {invalid.has('versionIds') && (
          <p id="versions-error" className="text-xs text-danger">
            {t.pickOne}
          </p>
        )}
      </fieldset>
      <Field label={t.asOf} hint={t.asOfHint} error={invalid.has('asOf') ? t.invalidDay : undefined}>
        {(c) => <Input {...c} className="w-44 font-mono" inputMode="numeric" value={asOf} onChange={(e) => onAsOf(e.target.value)} />}
      </Field>
    </div>
  );
}

/** The platform's AI budget, which the corpus' indexing and regression spend (AI-D4, CRP-D3), and its audited change. */
function PlatformBudget({ onChanged }: { onChanged: () => void }) {
  const m = useMessages();
  const t = m.corpus;
  const o = m.ops;
  const locale = useLocale();
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const key = [...accountKey, 'ops', 'corpus', 'ai-budget'];
  const budget = useQuery({ queryKey: key, queryFn: () => api<AiBudgetView>(`${BASE}/ai-budget`), staleTime: 0 });
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [invalid, setInvalid] = useState(false);
  // A decimal comma is read as the point the contract expects.
  const typed = amount.trim().replace(',', '.');
  const command: Command | undefined = open
    ? {
        title: t.changeBudgetTitle,
        text: t.changeBudgetText,
        submit: o.changeBudget,
        reason: true,
        extra: (
          <Field label={o.budgetAmount} error={invalid ? m.auth.fields.amount : undefined}>
            {(c) => <Input {...c} inputMode="decimal" autoComplete="off" className="w-40" value={amount} onChange={(e) => setAmount(e.target.value)} />}
          </Field>
        ),
        valid: () => {
          const ok = usdAmount.safeParse(typed).success;
          setInvalid(!ok);
          return ok;
        },
        run: (reason) => api<CommandResponse>(`${BASE}/ai-budget`, { method: 'POST', body: { monthlyLimitUsd: typed, reason } }),
        onDone: () => {
          onChanged();
          void queryClient.invalidateQueries({ queryKey: key });
        },
      }
    : undefined;
  return (
    <section aria-labelledby="platform-budget" className="mt-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="platform-budget" className="text-base font-semibold">
          {t.budgetTitle}
        </h2>
        <Button
          variant="outline"
          size="sm"
          disabled={!budget.data}
          onClick={() => {
            setInvalid(false);
            // In the interface language's own decimal separator; either one is read back.
            setAmount(budget.data?.limitMicroUsd == null ? '' : new Intl.NumberFormat(locale === 'es' ? 'es-ES' : 'en-GB', { useGrouping: false, maximumFractionDigits: 2 }).format(budget.data.limitMicroUsd / 1_000_000));
            setOpen(true);
          }}
        >
          {o.changeBudget}
        </Button>
      </div>
      <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.budgetText}</p>
      {budget.error ? (
        <div className="mt-3">
          <FormMessage tone="error">{errorText(m, budget.error)}</FormMessage>
        </div>
      ) : (
        budget.data && (
          <dl className="mt-3 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">{o.budgetLimit}</dt>
              <dd className="tabular-nums">{budget.data.limitMicroUsd === null ? t.budgetNone : budget.data.limitMicroUsd === 0 ? o.budgetDisabled : formatUsd(locale, budget.data.limitMicroUsd)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{o.budgetUsed}</dt>
              <dd className="tabular-nums">{formatUsd(locale, budget.data.usedMicroUsd)}</dd>
            </div>
          </dl>
        )
      )}
      <CommandDialog command={command} onClose={() => setOpen(false)} />
    </section>
  );
}