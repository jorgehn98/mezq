import type { VersionView } from '@mezq/contracts/documents';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Upload, X } from 'lucide-react';
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { Button } from '~/components/ui/button';
import { fill, plural, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { errorText } from '../errors.ts';
import { formatBytes } from '../format.ts';
import { LoadError } from '../load-error.tsx';
import { useUnsaved } from '../unsaved.ts';
import { nextPoll, POLL_MAX_MS, readDocument, type PollMemory } from './library.ts';
import { failedElsewhere, runUpload, type UploadItem } from './upload-flow.ts';
import { reasonTone, versionReason } from './version-reason.ts';
import { VersionBadge } from './version-status.tsx';

interface Uploads {
  items: readonly UploadItem[];
  start: (slug: string, file: File, documentId?: string) => Promise<void>;
  dismiss: (keys: readonly number[]) => void;
  /** Their end is on screen (UploadItem.seen). */
  see: (keys: readonly number[]) => void;
}
const UploadsContext = createContext<Uploads | undefined>(undefined);

/**
 * The account's uploads (DOC-D2), held above the pages: the intent, then the bytes with their
 * progress, which the user may cancel (upload-flow.ts). Moving through the app interrupts none of
 * them; closing the tab or signing out asks first, and signing out cuts them. When one ends, its
 * organization's documents are read again, so its version's state shows.
 */
export function UploadsProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [, accountId] = useAccountKey();
  const [items, setItems] = useState<UploadItem[]>([]);
  const next = useRef(0);
  const running = useRef(new Map<number, () => void>());
  useUnsaved('uploads', items.some((i) => i.status === 'sending'));
  useEffect(() => {
    const active = running.current;
    return () => active.forEach((stop) => stop());
  }, []);

  const start = useCallback(
    async (slug: string, file: File, documentId?: string) => {
      const key = next.current++;
      // The item exists before the upload reports anything: a refusal is reported at once.
      setItems((all) => [{ key, slug, target: documentId, name: file.name, sent: 0, total: file.size, status: 'sending', cancel: () => run.cancel() }, ...all]);
      const run = runUpload(slug, file, documentId, (change) => setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i))));
      running.current.set(key, run.stop);
      await run.done;
      running.current.delete(key);
      void queryClient.invalidateQueries({ queryKey: ['as', accountId, 'org', slug, 'documents'] });
    },
    [queryClient, accountId],
  );
  const dismiss = useCallback((keys: readonly number[]) => setItems((all) => all.filter((i) => !keys.includes(i.key))), []);
  const see = useCallback((keys: readonly number[]) => setItems((all) => all.map((i) => (keys.includes(i.key) ? { ...i, seen: true } : i))), []);
  const value = useMemo(() => ({ items, start, dismiss, see }), [items, start, dismiss, see]);
  return <UploadsContext value={value}>{children}</UploadsContext>;
}

/**
 * The uploads a page shows: a document's own, or every one of the organization in its library. Those
 * that had ended when the page is left have been seen there, and go with it.
 */
export function useUploads(slug: string, documentId?: string) {
  const uploads = use(UploadsContext);
  if (!uploads) throw new Error('useUploads outside the app shell');
  const { start, dismiss, see } = uploads;
  const items = uploads.items.filter((i) => i.slug === slug && (documentId === undefined || i.target === documentId));
  const seen = useRef<number[]>([]);
  // Marked while they are listed: once the page is left, the shell draws the next one before they go.
  useEffect(() => {
    const ended = items.filter((i) => i.status !== 'sending');
    seen.current = ended.map((i) => i.key);
    if (ended.some((i) => !i.seen)) see(seen.current);
  });
  useEffect(() => () => dismiss(seen.current), [dismiss]);
  return { items, start: (file: File) => start(slug, file, documentId), dismiss: (key: number) => dismiss([key]) };
}

/**
 * In the shell: the uploads that failed while the user was on another page, with the way to the
 * library, which says why. Outside their organization, only that there is one: a file's name is its content.
 */
export function FailedUploads() {
  const t = useMessages().app.documents;
  const locale = useLocale();
  const { pathname } = useLocation();
  const failed = failedElsewhere(use(UploadsContext)?.items ?? [], pathname);
  return failed.map(({ slug, names }) => (
    <div key={slug} role="alert" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger">
      <span className="min-w-0 break-words">{names ? fill(plural(locale, t.failedElsewhere, names.length), { names: names.join(', ') }) : t.failedInAnother}</span>
      <Link to={`/app/o/${slug}/documents`} className="font-medium underline underline-offset-4 hover:decoration-2">
        {names ? t.seeUploads : t.seeInAnother}
      </Link>
    </div>
  ));
}

/** The button that opens the file picker; each chosen file starts its own upload. */
export function UploadButton({ label, onFiles, variant = 'default', multiple = true }: { label: string; onFiles: (files: File[]) => void; variant?: 'default' | 'outline'; multiple?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple={multiple}
        hidden
        accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <Button variant={variant} onClick={() => input.current?.click()}>
        <Upload aria-hidden data-icon="inline-start" />
        {label}
      </Button>
    </>
  );
}

/** What can be uploaded, and where its text goes to be searched (AI-D7): said before the file is chosen. */
export function UploadNote() {
  const t = useMessages().app.documents;
  return (
    <p className="mt-3 max-w-[38rem] text-xs text-muted-foreground">
      {t.formats} {t.indexing}
    </p>
  );
}

/**
 * The page's uploads: progress while the bytes travel, then the state of the version each became
 * (`versions`, from the page's own reads, which refresh while it moves), or why it failed.
 */
export function UploadList({ items, versions, onDismiss }: { items: readonly UploadItem[]; versions: ReadonlyMap<string, VersionView>; onDismiss: (key: number) => void }) {
  const t = useMessages().app.documents;
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="uploads-title" className="grid gap-2">
      <h2 id="uploads-title" className="text-base font-semibold">
        {t.uploadsTitle}
      </h2>
      <ul className="grid divide-y rounded-lg border bg-card">
        {items.map((item) => (
          <UploadRow key={item.key} item={item} listed={item.versionId ? versions.get(item.versionId) : undefined} onDismiss={() => onDismiss(item.key)} />
        ))}
      </ul>
    </section>
  );
}

function UploadRow({ item, listed, onDismiss }: { item: UploadItem; listed: VersionView | undefined; onDismiss: () => void }) {
  const m = useMessages();
  const t = m.app.documents;
  const locale = useLocale();
  const accountKey = useAccountKey();
  const arrived = item.status === 'sent' || item.status === 'stopped';
  // A version the page does not list (a search hides it) is read on its own until it stops moving.
  const poll = useRef<PollMemory>({ unchanged: 0 });
  const own = useQuery({
    queryKey: [...accountKey, 'org', item.slug, 'documents', 'detail', item.documentId],
    queryFn: () => readDocument(item.slug, item.documentId as string),
    enabled: arrived && !listed && item.documentId !== undefined,
    // Until it is read once its state is not known, so it is asked for again.
    refetchInterval: (q) => (q.state.data ? nextPoll(poll.current, q.state, q.state.data.versions.filter((v) => v.id === item.versionId)) : POLL_MAX_MS),
  });
  const version = listed ?? own.data?.versions.find((v) => v.id === item.versionId);
  const reason = version && versionReason(m, version);
  const percent = item.total > 0 ? Math.round((item.sent / item.total) * 100) : 0;
  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="min-w-0 font-medium break-all">{item.name}</span>
        <span className="flex items-center gap-3 text-xs text-muted-foreground">
          {formatBytes(locale, item.total)}
          {item.status === 'sending' ? (
            <Button variant="outline" size="sm" aria-label={`${t.cancelUpload}: ${item.name}`} onClick={item.cancel}>
              {t.cancelUpload}
            </Button>
          ) : (
            <Button variant="ghost" size="icon" aria-label={`${t.dismiss}: ${item.name}`} title={t.dismiss} onClick={onDismiss}>
              <X aria-hidden />
            </Button>
          )}
        </span>
      </div>
      {item.status === 'sending' && (
        <div role="progressbar" aria-label={fill(t.progress, { name: item.name })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-primary transition-[width] forced-colors:bg-[Highlight]" style={{ width: `${percent}%` }} />
        </div>
      )}
      {arrived && (
        <div role="status" className="flex flex-wrap items-center gap-2">
          {version ? <VersionBadge state={version.state} /> : <span>{fill(item.status === 'sent' ? t.sent : t.stopped, { name: item.name })}</span>}
          {reason && version && <span className={reasonTone(version.state)}>{reason}</span>}
        </div>
      )}
      {arrived && !listed && own.error && <LoadError text={t.stateFailed} onRetry={() => void own.refetch()} />}
      {item.status === 'cancelled' && (
        <p role="status" className="text-muted-foreground">
          {t.cancelled}
        </p>
      )}
      {item.status === 'failed' && (
        <p role="alert" className="text-danger">
          {`${fill(t.failed, { name: item.name })} ${errorText(m, item.error)}`}
        </p>
      )}
    </li>
  );
}
