// The dialogs leave the checks of their fields to the API, whose refusal they show in place; the
// source form checks with the contract's schema before asking.
import {
  CORPUS_ANCHOR_PROFILES,
  CORPUS_IN_PROGRESS,
  CORPUS_LANGUAGES,
  createSourceRequest,
  LICENCE_OF,
  PUBLISHERS,
  type CorpusAnchorProfile,
  type CorpusLanguage,
  type CorpusOverview,
  type CorpusSourceView,
  type CorpusVersionView,
  type Publisher,
} from '@mezq/contracts/corpus';
import { usdAmount, type AiBudgetView } from '@mezq/contracts/ai';
import type { CommandResponse } from '@mezq/contracts/orgs';
import type { VersionState } from '@mezq/contracts/documents';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Library } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Input, NativeSelect } from '~/components/ui/input';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, upload } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { errorText } from '../errors.ts';
import { formatBytes, formatDateTime, formatUsd } from '../format.ts';
import { validate } from '../forms.ts';
import { PageError } from '../org/page-error.tsx';
import { reasonTone, versionReason } from '../org/version-reason.ts';
import { regulatoryBadge, releaseBadge, versionBadge } from './corpus-status.ts';

const BASE = '/api/ops/corpus';

type Notice = 'sourceCreated' | 'versionCreated' | 'uploaded' | 'retried' | 'datesChanged' | 'datesUnchanged' | 'releaseCreated' | 'budgetChanged';
type Pending = { kind: 'addVersion'; source: CorpusSourceView } | { kind: 'changeDates'; source: CorpusSourceView; version: CorpusVersionView } | { kind: 'build' };
type VersionDraft = { edition: string; language: CorpusLanguage; url: string };
const NEW_VERSION: VersionDraft = { edition: '', language: 'en', url: '' };
const empty = (value: string) => (value.trim() === '' ? null : value.trim());

/** Date fields of a version, as typed: a draft has none. */
interface DatesDraft {
  draft: boolean;
  effectiveFrom: string;
  effectiveTo: string;
}
const NO_DATES: DatesDraft = { draft: false, effectiveFrom: '', effectiveTo: '' };
const draftOf = (v: CorpusVersionView): DatesDraft => ({ draft: v.draft, effectiveFrom: v.effectiveFrom ?? '', effectiveTo: v.effectiveTo ?? '' });
const datesOf = (d: DatesDraft) => ({ draft: d.draft, effectiveFrom: d.draft ? null : empty(d.effectiveFrom), effectiveTo: d.draft ? null : empty(d.effectiveTo) });

function DateFields({ value, onChange, invalid }: { value: DatesDraft; onChange: (next: DatesDraft) => void; invalid: boolean }) {
  const t = useMessages().corpus;
  return (
    <div className="grid gap-4">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 accent-primary" checked={value.draft} onChange={(e) => onChange({ ...value, draft: e.target.checked })} />
        {t.draft}
      </label>
      {!value.draft && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t.effectiveFrom} hint={t.dateHint} error={invalid ? t.invalidField : undefined}>
            {(c) => <Input {...c} className="font-mono" inputMode="numeric" placeholder="2026-01-31" value={value.effectiveFrom} onChange={(e) => onChange({ ...value, effectiveFrom: e.target.value })} />}
          </Field>
          <Field label={t.effectiveTo}>
            {(c) => <Input {...c} className="font-mono" inputMode="numeric" value={value.effectiveTo} onChange={(e) => onChange({ ...value, effectiveTo: e.target.value })} />}
          </Field>
        </div>
      )}
    </div>
  );
}

/**
 * `/app/corpus`: the operator's console of the regulatory corpus (CRP-D1). Sources and their
 * versions, each PDF uploaded by hand from its official page, and the releases built from them; the
 * API refuses what the core does not allow, and its answer is shown as is.
 */
export default function CorpusConsole() {
  const m = useMessages();
  const t = m.corpus;
  const locale = useLocale();
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const key = [...accountKey, 'ops', 'corpus'];
  // Read again while a version moves through the pipeline.
  const overview = useQuery({
    queryKey: key,
    queryFn: () => api<CorpusOverview>(BASE),
    refetchInterval: (q) => (q.state.data?.sources.some((s) => s.versions.some((v) => CORPUS_IN_PROGRESS.includes(v.state))) ? 2000 : false),
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: key });
  // Kept as choices, not texts, so they follow a change of language.
  const [notice, setNotice] = useState<Notice>();
  const [pending, setPending] = useState<Pending>();
  const fields = useRef<{ version: VersionDraft; dates: DatesDraft; picked: Set<string>; asOf: string }>({ version: NEW_VERSION, dates: NO_DATES, picked: new Set(), asOf: '' });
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

  const sources = overview.data?.sources ?? [];
  const releases = overview.data?.releases ?? [];
  const ready = sources.flatMap((s) => s.versions.filter((v) => v.contentSha256 !== null && v.state !== 'rejected' && v.state !== 'requires_ocr').map((v) => ({ source: s, version: v })));

  // Built on every render from what is pending, so its texts follow the language; the fields keep
  // their own state and report it to `fields`.
  function commandFor(p: Pending): Command {
    // Read only inside the callbacks, after rendering.
    const f = () => fields.current;
    if (p.kind === 'addVersion') {
      return {
        title: fill(t.addVersionTitle, { name: p.source.title }),
        text: t.addVersionText,
        submit: t.addVersion,
        reason: false,
        extra: <VersionFields onChange={(v, d) => ((f().version = v), (f().dates = d))} />,
        run: () => api(`${BASE}/sources/${p.source.id}/versions`, { method: 'POST', body: { ...f().version, url: f().version.url.trim(), ...datesOf(f().dates) } }),
        onDone: done('versionCreated'),
      };
    }
    if (p.kind === 'changeDates') {
      return {
        title: fill(t.changeDatesTitle, { name: `${p.source.title} · ${p.version.edition}` }),
        text: t.changeDatesText,
        submit: t.changeDates,
        reason: true,
        extra: <DatesEditor initial={draftOf(p.version)} onChange={(d) => (f().dates = d)} />,
        run: (reason) => api<CommandResponse>(`${BASE}/versions/${p.version.id}/dates`, { method: 'POST', body: { ...datesOf(f().dates), reason } }),
        onDone: (result) => done((result as CommandResponse).status === 'unchanged' ? 'datesUnchanged' : 'datesChanged')(),
      };
    }
    return {
      title: t.buildReleaseTitle,
      text: t.buildReleaseText,
      submit: t.buildRelease,
      reason: false,
      extra: <ReleasePicker ready={ready} onChange={(ids, day) => ((f().picked = ids), (f().asOf = day))} />,
      run: () => api<{ id: string }>(`${BASE}/releases`, { method: 'POST', body: { versionIds: [...f().picked], ...(empty(f().asOf) ? { asOf: empty(f().asOf) } : {}) } }),
      onDone: done('releaseCreated'),
    };
  }

  function open(p: Pending) {
    fields.current = {
      version: NEW_VERSION,
      dates: p.kind === 'changeDates' ? draftOf(p.version) : NO_DATES,
      picked: new Set(),
      asOf: '',
    };
    setPending(p);
  }

  const retry = useMutation({ mutationFn: (id: string) => api(`${BASE}/versions/${id}/retry`, { method: 'POST', body: {} }), onSuccess: done('retried') });

  return (
    <>
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          <Button variant="outline" disabled={ready.length === 0} onClick={() => open({ kind: 'build' })}>
            {t.buildRelease}
          </Button>
        }
      />
      <div className="mt-6 grid gap-3">
        {notice && <FormMessage tone="success">{notice === 'budgetChanged' ? m.ops.budgetChanged : t[notice]}</FormMessage>}
        {retry.error && <FormMessage tone="error">{errorText(m, retry.error)}</FormMessage>}
      </div>

      {overview.isPending ? (
        <ContentSkeleton />
      ) : overview.error ? (
        <PageError error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <>
          <PlatformBudget onChanged={() => setNotice('budgetChanged')} />

          <section aria-labelledby="releases" className="mt-8 grid gap-4">
            <h2 id="releases" className="text-base font-semibold">
              {t.releasesTitle}
            </h2>
            {releases.length === 0 ? (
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
                    {releases.map((r) => (
                      <tr key={r.id}>
                        <td className="px-4 py-3">
                          <Link to={`/app/corpus/releases/${r.id}`} className="font-medium text-link underline-offset-4 hover:underline">
                            {fill(t.release, { number: r.number })}
                          </Link>
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={releaseBadge(r.status)}>{t.statuses[r.status]}</Badge>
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
          </section>

          <section aria-labelledby="sources" className="mt-10 grid gap-4">
            <h2 id="sources" className="text-base font-semibold">
              {t.sourcesTitle}
            </h2>
            {sources.length === 0 && <EmptyState icon={Library} title={t.noSourcesTitle} text={t.noSourcesText} />}
            {sources.map((source) => (
              <SourcePanel
                key={source.id}
                source={source}
                onAddVersion={() => open({ kind: 'addVersion', source })}
                onChangeDates={(version) => open({ kind: 'changeDates', source, version })}
                onRetry={(v) => retry.mutate(v.id)}
                onUploaded={done('uploaded')}
              />
            ))}
          </section>

          <section aria-labelledby="new-source" className="mt-10 rounded-lg border bg-card p-5 sm:p-6">
            <h2 id="new-source" className="text-base font-semibold">
              {t.newSource}
            </h2>
            <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.newSourceText}</p>
            <form noValidate onSubmit={submit} className="mt-4 grid max-w-xl gap-5">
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
              <Button type="submit" className="justify-self-start" disabled={create.isPending}>
                {t.createSource}
              </Button>
            </form>
          </section>
        </>
      )}
      <CommandDialog command={pending && commandFor(pending)} onClose={() => setPending(undefined)} />
    </>
  );
}

function SourcePanel({
  source,
  onAddVersion,
  onChangeDates,
  onRetry,
  onUploaded,
}: {
  source: CorpusSourceView;
  onAddVersion: () => void;
  onChangeDates: (v: CorpusVersionView) => void;
  onRetry: (v: CorpusVersionView) => void;
  onUploaded: () => void;
}) {
  const m = useMessages();
  const t = m.corpus;
  const locale = useLocale();
  const headingId = `source-${source.id}`;
  return (
    <section aria-labelledby={headingId} className="rounded-lg border bg-card">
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
        <div className="overflow-x-auto">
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
                const reason = versionReason(m, { ...v, state: v.state as VersionState });
                return (
                  <tr key={v.id} className="align-top">
                    <td className="px-4 py-3">
                      <span className="font-medium">{v.edition}</span>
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
                          {fill(t.chunks, { count: v.chunks })}
                          {v.pagesWithoutText ? ` · ${fill(t.gaps, { count: v.pagesWithoutText })}` : ''}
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
                      ) : (
                        <UploadButton version={v} name={`${source.title} · ${v.edition}`} onDone={onUploaded} />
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
function UploadButton({ version, name, onDone }: { version: CorpusVersionView; name: string; onDone: () => void }) {
  const m = useMessages();
  const t = m.corpus;
  const input = useRef<HTMLInputElement>(null);
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState<unknown>();
  async function send(file: File | undefined) {
    if (!file) return;
    setError(undefined);
    setSending(file.name);
    try {
      await upload(`${BASE}/versions/${version.id}/file?fileName=${encodeURIComponent(file.name)}`, file, () => undefined);
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setSending(undefined);
      if (input.current) input.current.value = '';
    }
  }
  return (
    <div className="grid gap-1">
      <input ref={input} type="file" accept="application/pdf,.pdf" className="sr-only" tabIndex={-1} aria-label={fill(t.uploadPdfOf, { name })} onChange={(e) => void send(e.target.files?.[0])} />
      <Button variant="outline" size="sm" className="justify-self-start" disabled={sending !== undefined} onClick={() => input.current?.click()}>
        {sending ? fill(t.uploading, { name: sending }) : t.uploadPdf}
      </Button>
      {error !== undefined && <p className="text-xs text-danger">{errorText(m, error)}</p>}
    </div>
  );
}

function VersionFields({ onChange }: { onChange: (version: VersionDraft, dates: DatesDraft) => void }) {
  const t = useMessages().corpus;
  const [version, setVersion] = useState(NEW_VERSION);
  const [dates, setDates] = useState(NO_DATES);
  const update = (v: VersionDraft, d: DatesDraft) => {
    setVersion(v);
    setDates(d);
    onChange(v, d);
  };
  return (
    <div className="grid gap-4">
      <Field label={t.edition}>{(c) => <Input {...c} value={version.edition} onChange={(e) => update({ ...version, edition: e.target.value }, dates)} />}</Field>
      <Field label={t.language}>
        {(c) => (
          <NativeSelect {...c} className="w-48" value={version.language} onChange={(e) => update({ ...version, language: e.target.value as CorpusLanguage }, dates)}>
            {CORPUS_LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {t.languages[l]}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t.url} hint={t.urlHint}>
        {(c) => <Input {...c} type="url" className="font-mono" spellCheck={false} value={version.url} onChange={(e) => update({ ...version, url: e.target.value }, dates)} />}
      </Field>
      <DateFields value={dates} onChange={(d) => update(version, d)} invalid={false} />
    </div>
  );
}

function DatesEditor({ initial, onChange }: { initial: DatesDraft; onChange: (dates: DatesDraft) => void }) {
  const [dates, setDates] = useState(initial);
  return (
    <DateFields
      value={dates}
      invalid={false}
      onChange={(d) => {
        setDates(d);
        onChange(d);
      }}
    />
  );
}

function ReleasePicker({ ready, onChange }: { ready: { source: CorpusSourceView; version: CorpusVersionView }[]; onChange: (ids: Set<string>, asOf: string) => void }) {
  const t = useMessages().corpus;
  const [picked, setPicked] = useState(new Set<string>());
  const [asOf, setAsOf] = useState('');
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
    onChange(next, asOf);
  };
  return (
    <div className="grid gap-4">
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t.pickVersions}</legend>
        {ready.length === 0 && <p className="text-sm text-muted-foreground">{t.noReady}</p>}
        <div className="grid max-h-64 gap-2 overflow-y-auto">
          {ready.map(({ source, version }) => (
            <label key={version.id} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={picked.has(version.id)} onChange={(e) => toggle(version.id, e.target.checked)} />
              <span>
                {source.title} · {version.edition}
                <span className="block font-mono text-xs text-muted-foreground">
                  {source.code} · {t.regulatory[version.stateToday]}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <Field label={t.asOf} hint={t.asOfHint}>
        {(c) => (
          <Input
            {...c}
            className="w-44 font-mono"
            inputMode="numeric"
            value={asOf}
            onChange={(e) => {
              setAsOf(e.target.value);
              onChange(picked, e.target.value);
            }}
          />
        )}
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