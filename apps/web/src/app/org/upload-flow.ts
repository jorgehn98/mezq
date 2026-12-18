import { MAX_UPLOAD_BYTES, uploadIntentRequest, type DocumentDetail, type UploadIntentResponse, type VersionState } from '@mezq/contracts/documents';
import { api, ApiError, isApiError, upload } from '../api.ts';
import { validate } from '../forms.ts';

/**
 * One upload of a page: its bytes on their way, then the version it became (`sent`), refused
 * (`failed`), cancelled as the server confirmed (`cancelled`), or `stopped` when the cancellation
 * could not be confirmed and the bytes were still on their way: its version's state says the rest.
 */
export interface UploadItem {
  key: number;
  name: string;
  sent: number;
  total: number;
  status: 'sending' | 'sent' | 'failed' | 'cancelled' | 'stopped';
  versionId?: string;
  error?: unknown;
  cancel?: () => void;
}

type Change = Partial<Omit<UploadItem, 'key' | 'name'>>;

/** Why a file is refused before anything is sent, with the contract's own rules. */
function refusal(file: File, documentId: string | undefined): string | undefined {
  if (file.name.normalize('NFC').trim().length > 255) return 'file_name_too_long';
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
 * is said, and the connection is closed only while its bytes are still on their way.
 */
export function runUpload(slug: string, file: File, documentId: string | undefined, report: (change: Change) => void): { cancel: () => void; done: Promise<void> } {
  const abort = new AbortController();
  let intent: UploadIntentResponse | undefined;
  let requested = false;
  let outcome: 'cancelled' | 'stopped' | undefined;

  async function stateOf(target: UploadIntentResponse): Promise<VersionState | undefined> {
    try {
      const detail = await api<DocumentDetail>(`/api/orgs/${slug}/documents/${target.documentId}`, { poll: true });
      return detail.versions.find((v) => v.id === target.versionId)?.state;
    } catch {
      return undefined;
    }
  }

  async function cancelOnServer(target: UploadIntentResponse): Promise<void> {
    try {
      await api(`/api/orgs/${slug}/documents/uploads/${target.versionId}/cancel`, { method: 'POST', body: {} });
      outcome = 'cancelled';
      abort.abort();
    } catch (error) {
      // The bytes already arrived: the upload goes on and ends as its version is.
      if (isApiError(error, 409)) return;
      const state = await stateOf(target);
      if (state !== undefined && OPEN.includes(state)) {
        outcome = 'stopped';
        abort.abort();
      }
    }
  }

  const cancel = () => {
    if (requested) return;
    requested = true;
    // Before the intent answers, the cancellation waits for it (below).
    if (intent) void cancelOnServer(intent);
  };

  const done = (async () => {
    const refused = refusal(file, documentId);
    if (refused) return report({ status: 'failed', error: new ApiError(400, refused), cancel: undefined });
    try {
      intent = await api<UploadIntentResponse>(`/api/orgs/${slug}/documents/uploads`, {
        method: 'POST',
        body: { fileName: file.name, size: file.size, ...(documentId ? { documentId } : {}) },
      });
      report({ versionId: intent.versionId });
      // Cancelled while the intent was on its way: closed on the server first, and nothing is sent.
      if (requested) await cancelOnServer(intent);
      await upload(intent.uploadUrl, file, (sent, total) => report({ sent, total }), abort.signal);
      report({ status: 'sent', sent: file.size, cancel: undefined });
    } catch (error) {
      report(outcome ? { status: outcome, cancel: undefined } : { status: 'failed', error, cancel: undefined });
    }
  })();

  return { cancel, done };
}