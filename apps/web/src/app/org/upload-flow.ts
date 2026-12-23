import { fileName, MAX_UPLOAD_BYTES, uploadIntentRequest, type DocumentDetail, type UploadIntentResponse, type VersionState, type VersionView } from '@mezq/contracts/documents';
import { api, ApiError, isApiError, upload } from '../api.ts';
import { validate } from '../forms.ts';

/**
 * One upload: its bytes on their way, then the version it became (`sent`), refused (`failed`),
 * cancelled as the server confirmed (`cancelled`), or `stopped` when the cancellation could not be
 * confirmed and the bytes were still on their way: its version's state says the rest.
 */
export interface UploadItem {
  key: number;
  /** The organization it belongs to: another one never lists it. */
  slug: string;
  /** The document whose page it was started from, if it is a new version. */
  target?: string;
  name: string;
  sent: number;
  total: number;
  status: 'sending' | 'sent' | 'failed' | 'cancelled' | 'stopped';
  /** What it became, once the server took the intent. */
  documentId?: string;
  versionId?: string;
  error?: unknown;
  /** Its end was on screen in a page that lists it: it is not announced again. */
  seen?: boolean;
  cancel?: () => void;
}

/**
 * The uploads that failed and nobody has seen, by organization, that the page at `pathname` does not
 * list: the library lists its own, a document's page those started from it. Their names are the
 * organization's, so only its own pages get them.
 */
export function failedElsewhere(items: readonly UploadItem[], pathname: string): { slug: string; names: string[] | undefined }[] {
  const failed = new Map<string, string[]>();
  for (const i of items) {
    const library = `/app/o/${i.slug}/documents`;
    if (i.status !== 'failed' || i.seen || pathname === library || (i.target !== undefined && pathname === `${library}/${i.target}`)) continue;
    failed.set(i.slug, [...(failed.get(i.slug) ?? []), i.name]);
  }
  return [...failed].map(([slug, names]) => ({ slug, names: `${pathname}/`.startsWith(`/app/o/${slug}/`) ? names : undefined }));
}

type Change = Partial<Pick<UploadItem, 'sent' | 'total' | 'status' | 'documentId' | 'versionId' | 'error' | 'cancel'>>;

/** Why a file is refused before anything is sent, with the contract's own rules. */
function refusal(file: File, documentId: string | undefined): string | undefined {
  if (file.name.normalize('NFC').trim().length > 255) return 'file_name_too_long';
  if (!fileName.safeParse(file.name).success) return 'file_name_invalid';
  if (file.size === 0) return 'file_empty';
  if (file.size > MAX_UPLOAD_BYTES) return 'file_too_large';
  return validate(uploadIntentRequest, { fileName: file.name, size: file.size, ...(documentId ? { documentId } : {}) }).ok ? undefined : 'unsupported_format';
}

/** States in which the bytes have not arrived yet, so stopping the connection still stops the upload. */
const OPEN: readonly VersionState[] = ['uploading', 'receiving'];

/**
 * Runs one upload (DOC-D2): the intent, then the bytes, reporting each change. `cancel()` asks the
 * server first and acts on its answer: confirmed, the connection is closed and the upload reads
 * «cancelled»; refused because the bytes already arrived (409), nothing is stopped and the upload
 * ends as the version really is; unanswered (a network failure), the version is read before anything
 * is said, and the connection is closed only while its bytes are still on their way. When neither
 * answers, the upload goes on and cancelling can be asked for again. `stop()` closes the connection
 * without asking: the user signs out.
 */
export function runUpload(slug: string, file: File, documentId: string | undefined, report: (change: Change) => void): { cancel: () => void; stop: () => void; done: Promise<void> } {
  const abort = new AbortController();
  let intent: UploadIntentResponse | undefined;
  let requested = false;
  let cancelling: Promise<void> | undefined;
  let outcome: 'cancelled' | 'stopped' | undefined;
  const end = (as: 'cancelled' | 'stopped') => {
    outcome ??= as;
    abort.abort();
  };

  async function versionOf(target: UploadIntentResponse): Promise<VersionView | undefined> {
    try {
      const detail = await api<DocumentDetail>(`/api/orgs/${slug}/documents/${target.documentId}`, { poll: true });
      return detail.versions.find((v) => v.id === target.versionId);
    } catch {
      return undefined;
    }
  }

  async function cancelOnServer(target: UploadIntentResponse): Promise<void> {
    try {
      await api(`/api/orgs/${slug}/documents/uploads/${target.versionId}/cancel`, { method: 'POST', body: {} });
      end('cancelled');
    } catch (error) {
      // The bytes already arrived: the upload goes on and ends as its version is.
      if (isApiError(error, 409)) return;
      const version = await versionOf(target);
      // Cancelled there, and only its answer was lost.
      if (version?.failure?.code === 'upload_cancelled') end('cancelled');
      else if (version && OPEN.includes(version.state)) end('stopped');
      else if (!version) requested = false;
    }
  }

  const cancel = () => {
    if (requested) return;
    requested = true;
    // Before the intent answers, the cancellation waits for it (below).
    if (intent) cancelling = cancelOnServer(intent);
  };

  const done = (async () => {
    const refused = refusal(file, documentId);
    if (refused) return report({ status: 'failed', error: new ApiError(400, refused), cancel: undefined });
    try {
      intent = await api<UploadIntentResponse>(`/api/orgs/${slug}/documents/uploads`, {
        method: 'POST',
        body: { fileName: file.name, size: file.size, ...(documentId ? { documentId } : {}) },
      });
      report({ documentId: intent.documentId, versionId: intent.versionId });
      // Cancelled while the intent was on its way: closed on the server, and nothing is sent whatever it answers.
      if (requested) {
        await cancelOnServer(intent);
        end('stopped');
      }
      await upload(intent.uploadUrl, file, (sent, total) => report({ sent, total }), abort.signal);
      report({ status: 'sent', sent: file.size, cancel: undefined });
    } catch (error) {
      // The bytes' refusal can arrive before the answer to the cancellation that caused it.
      await cancelling;
      report(outcome ? { status: outcome, cancel: undefined } : { status: 'failed', error, cancel: undefined });
    }
  })();

  return { cancel, stop: () => end('stopped'), done };
}
