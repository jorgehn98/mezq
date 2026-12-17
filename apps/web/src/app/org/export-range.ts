/** At most this many events per export (AUD-D6); the server refuses a larger range. */
export const MAX_EXPORT = 10_000;

/**
 * The range an export asks for from what the form holds. An empty end is the newest position known
 * (`head`); an empty start is the latest MAX_EXPORT events up to that end, so the first click works
 * on a long trail too. Values are left as typed for the contract to validate.
 */
export function exportRange(fromField: string, toField: string, head: number | undefined): { fromSeq: string; toSeq?: string } {
  const toSeq = toField.trim() || (head === undefined ? undefined : String(head));
  const end = toSeq === undefined ? undefined : Number(toSeq);
  const fromSeq = fromField.trim() || String(end !== undefined && Number.isSafeInteger(end) ? Math.max(1, end - MAX_EXPORT + 1) : 1);
  return toSeq === undefined ? { fromSeq } : { fromSeq, toSeq };
}
