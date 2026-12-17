import { MAX_UPLOAD_BYTES, uploadIntentRequest, type UploadIntentResponse } from '@mezq/contracts/documents';
import { useQueryClient } from '@tanstack/react-query';
import { Upload, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError, upload } from '../api.ts';
import { errorText } from '../errors.ts';
import { formatBytes } from '../format.ts';
import { validate } from '../forms.ts';

/** One upload of this page: its bytes on their way, then done or refused. */
export interface UploadItem {
  key: number;
  name: string;
  sent: number;
  total: number;
  status: 'sending' | 'done' | 'failed';
  error?: unknown;
}

/**
 * The uploads started from a page (DOC-D2): the intent, then the bytes with their progress. The same
 * contract schema the API applies refuses a file here before anything is sent; when one ends, the
 * organization's documents are read again, so its state shows.
 */
export function useUploads(slug: string) {
  const queryClient = useQueryClient();
  const accountKey = useAccountKey();
  const [items, setItems] = useState<UploadItem[]>([]);
  const next = useRef(0);
  const update = (key: number, change: Partial<UploadItem>) => setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i)));

  async function start(file: File, documentId?: string) {
    const key = next.current++;
    setItems((all) => [{ key, name: file.name, sent: 0, total: file.size, status: 'sending' }, ...all]);
    const checked = validate(uploadIntentRequest, { fileName: file.name, size: file.size, ...(documentId ? { documentId } : {}) });
    if (!checked.ok) {
      const code = file.size > MAX_UPLOAD_BYTES ? 'file_too_large' : 'unsupported_format';
      return update(key, { status: 'failed', error: new ApiError(400, code) });
    }
    try {
      const intent = await api<UploadIntentResponse>(`/api/orgs/${slug}/documents/uploads`, { method: 'POST', body: checked.data });
      await upload(intent.uploadUrl, file, (sent, total) => update(key, { sent, total }));
      update(key, { status: 'done', sent: file.size });
    } catch (error) {
      update(key, { status: 'failed', error });
    } finally {
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', slug, 'documents'] });
    }
  }

  return { items, start, dismiss: (key: number) => setItems((all) => all.filter((i) => i.key !== key)) };
}

/** The button that opens the file picker; each chosen file starts its own upload. */
export function UploadButton({ label, onFiles, variant = 'default' }: { label: string; onFiles: (files: File[]) => void; variant?: 'default' | 'outline' }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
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

/** The page's uploads with their progress; finished ones can be dismissed. */
export function UploadList({ items, onDismiss }: { items: UploadItem[]; onDismiss: (key: number) => void }) {
  const m = useMessages();
  const t = m.app.documents;
  const locale = useLocale();
  if (items.length === 0) return null;
  return (
    <ul aria-label={t.upload} className="grid divide-y rounded-lg border bg-card">
      {items.map((item) => {
        const percent = item.total > 0 ? Math.round((item.sent / item.total) * 100) : 0;
        return (
          <li key={item.key} className="grid gap-2 px-4 py-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="min-w-0 break-all font-medium">{item.name}</span>
              <span className="flex items-center gap-3 text-xs text-muted-foreground">
                {formatBytes(locale, item.total)}
                {item.status !== 'sending' && (
                  <Button variant="ghost" size="icon" aria-label={`${t.dismiss}: ${item.name}`} title={t.dismiss} onClick={() => onDismiss(item.key)}>
                    <X aria-hidden />
                  </Button>
                )}
              </span>
            </div>
            {item.status === 'sending' && (
              <div
                role="progressbar"
                aria-label={fill(t.progress, { name: item.name })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-1.5 overflow-hidden rounded-full bg-muted"
              >
                <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
              </div>
            )}
            {item.status === 'done' && (
              <p role="status" className="text-success">
                {fill(t.sent, { name: item.name })}
              </p>
            )}
            {item.status === 'failed' && (
              <p role="alert" className="text-danger">
                {`${fill(t.failed, { name: item.name })} ${errorText(m, item.error)}`}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}