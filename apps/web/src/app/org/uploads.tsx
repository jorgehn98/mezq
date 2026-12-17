import { MAX_UPLOAD_BYTES, uploadIntentRequest, type UploadIntentResponse, type VersionView } from '@mezq/contracts/documents';
import { useQueryClient } from '@tanstack/react-query';
import { Upload, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, upload } from '../api.ts';
import { errorText } from '../errors.ts';
import { formatBytes } from '../format.ts';
import { validate } from '../forms.ts';
import { versionReason, VersionBadge } from './version-status.tsx';

/** One upload of this page: its bytes on their way, then the version it became, refused or cancelled. */
export interface UploadItem {
  key: number;
  name: string;
  sent: number;
  total: number;
  status: 'sending' | 'sent' | 'failed' | 'cancelled';
  versionId?: string;
  error?: unknown;
  cancel?: () => void;
}

/** Why a file is refused before anything is sent, with the contract's own rules. */
function refusal(file: File, documentId: string | undefined): string | undefined {
  if (file.name.normalize('NFC').trim().length > 255) return 'file_name_too_long';
  if (file.size > MAX_UPLOAD_BYTES) return 'file_too_large';
  return validate(uploadIntentRequest, { fileName: file.name, size: file.size, ...(documentId ? { documentId } : {}) }).ok ? undefined : 'unsupported_format';
}

/**
 * The uploads started from a page (DOC-D2): the intent, then the bytes with their progress, which
 * the user may cancel. While one is on its way, leaving the page asks first. When one ends, the
 * organization's documents are read again, so its version's state shows.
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
    const abort = new AbortController();
    let versionId: string | undefined;
    // The server learns of a cancellation before the connection closes, so the version says
    // «cancelled» rather than «cut»; the bytes stop either way.
    const cancelOnServer = () =>
      versionId ? api(`/api/orgs/${slug}/documents/uploads/${versionId}/cancel`, { method: 'POST', body: {} }).catch(() => undefined) : Promise.resolve(undefined);
    const cancel = () => void cancelOnServer().finally(() => abort.abort());
    setItems((all) => [{ key, name: file.name, sent: 0, total: file.size, status: 'sending', cancel }, ...all]);
    const refused = refusal(file, documentId);
    if (refused) return update(key, { status: 'failed', error: new ApiError(400, refused), cancel: undefined });
    try {
      const intent = await api<UploadIntentResponse>(`/api/orgs/${slug}/documents/uploads`, {
        method: 'POST',
        body: { fileName: file.name, size: file.size, ...(documentId ? { documentId } : {}) },
      });
      versionId = intent.versionId;
      update(key, { versionId });
      // Cancelled while the intent was on its way: it is closed on the server, and nothing is sent.
      if (abort.signal.aborted) await cancelOnServer();
      await upload(intent.uploadUrl, file, (sent, total) => update(key, { sent, total }), abort.signal);
      update(key, { status: 'sent', sent: file.size, cancel: undefined });
    } catch (error) {
      update(key, abort.signal.aborted ? { status: 'cancelled', cancel: undefined } : { status: 'failed', error, cancel: undefined });
    } finally {
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', slug, 'documents'] });
    }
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
                  <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
                </div>
              )}
              {item.status === 'sent' && (
                <div role="status" className="flex flex-wrap items-center gap-2">
                  {version ? <VersionBadge state={version.state} /> : <span>{fill(t.sent, { name: item.name })}</span>}
                  {reason && <span className="text-danger">{reason}</span>}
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