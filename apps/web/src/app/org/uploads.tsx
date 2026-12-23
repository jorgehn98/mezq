import type { VersionView } from '@mezq/contracts/documents';
import { useQueryClient } from '@tanstack/react-query';
import { Upload, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { errorText } from '../errors.ts';
import { formatBytes } from '../format.ts';
import { runUpload, type UploadItem } from './upload-flow.ts';
import { reasonTone, versionReason } from './version-reason.ts';
import { VersionBadge } from './version-status.tsx';

/**
 * The uploads started from a page (DOC-D2): the intent, then the bytes with their progress, which
 * the user may cancel (upload-flow.ts). While one is on its way, leaving the page asks first. When
 * one ends, the organization's documents are read again, so its version's state shows.
 */
export function useUploads(slug: string) {
  const queryClient = useQueryClient();
  const accountKey = useAccountKey();
  const [items, setItems] = useState<UploadItem[]>([]);
  const next = useRef(0);
  const update = (key: number, change: Partial<UploadItem>) => setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i)));

  const sending = items.some((i) => i.status === 'sending');
  useEffect(() => {
    if (!sending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [sending]);

  async function start(file: File, documentId?: string) {
    const key = next.current++;
    // The item exists before the upload reports anything: a refusal is reported at once.
    setItems((all) => [{ key, name: file.name, sent: 0, total: file.size, status: 'sending', cancel: () => run.cancel() }, ...all]);
    const run = runUpload(slug, file, documentId, (change) => update(key, change));
    await run.done;
    void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', slug, 'documents'] });
  }

  return { items, start, dismiss: (key: number) => setItems((all) => all.filter((i) => i.key !== key)) };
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

/**
 * The page's uploads: progress while the bytes travel, then the state of the version each became
 * (`versions`, from the page's own reads, which refresh while it moves), or why it failed.
 */
export function UploadList({ items, versions, onDismiss }: { items: UploadItem[]; versions: ReadonlyMap<string, VersionView>; onDismiss: (key: number) => void }) {
  const m = useMessages();
  const t = m.app.documents;
  const locale = useLocale();
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="uploads-title" className="grid gap-2">
      <h2 id="uploads-title" className="text-base font-semibold">
        {t.uploadsTitle}
      </h2>
      <ul className="grid divide-y rounded-lg border bg-card">
        {items.map((item) => {
          const percent = item.total > 0 ? Math.round((item.sent / item.total) * 100) : 0;
          const version = item.versionId ? versions.get(item.versionId) : undefined;
          const reason = version && versionReason(m, version);
          return (
            <li key={item.key} className="grid gap-2 px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="min-w-0 font-medium break-all">{item.name}</span>
                <span className="flex items-center gap-3 text-xs text-muted-foreground">
                  {formatBytes(locale, item.total)}
                  {item.status === 'sending' ? (
                    <Button variant="outline" size="sm" aria-label={`${t.cancelUpload}: ${item.name}`} onClick={item.cancel}>
                      {t.cancelUpload}
                    </Button>
                  ) : (
                    <Button variant="ghost" size="icon" aria-label={`${t.dismiss}: ${item.name}`} title={t.dismiss} onClick={() => onDismiss(item.key)}>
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
              {(item.status === 'sent' || item.status === 'stopped') && (
                <div role="status" className="flex flex-wrap items-center gap-2">
                  {version ? <VersionBadge state={version.state} /> : <span>{fill(item.status === 'sent' ? t.sent : t.stopped, { name: item.name })}</span>}
                  {reason && version && <span className={reasonTone(version.state)}>{reason}</span>}
                </div>
              )}
              {item.status === 'cancelled' && <p role="status" className="text-muted-foreground">{t.cancelled}</p>}
              {item.status === 'failed' && (
                <p role="alert" className="text-danger">
                  {`${fill(t.failed, { name: item.name })} ${errorText(m, item.error)}`}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}