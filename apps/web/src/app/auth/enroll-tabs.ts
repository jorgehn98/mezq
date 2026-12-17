/*
 * Tabs of one browser share the pending session, and each TOTP enrollment replaces the previous
 * unverified factor (IDN-D12): a second tab that enrolled on opening would silently invalidate the
 * QR code another tab shows. The tab that enrolls leaves a mark (its id and the time) in storage;
 * another tab finding a recent mark waits for an explicit "generate a new code".
 */
export const ENROLL_SIGNAL = 'mezq.enroll';
const TAB_KEY = 'mezq.tab';
/** A pending session lasts ten minutes (IDN-D4); an older mark belongs to no live enrollment. */
const PENDING_MS = 10 * 60_000;

/** This tab's id, kept for the tab's life (a reload keeps it). */
export function thisTab(): string {
  try {
    let id = sessionStorage.getItem(TAB_KEY);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(TAB_KEY, id);
    }
    return id;
  } catch {
    return 'unknown';
  }
}

/** Whether `mark` (`<tab id>:<ms>`) says another tab enrolled within the pending window. */
export function enrolledElsewhere(mark: string | null, tabId: string, now: number): boolean {
  const [tab, at] = mark?.split(':') ?? [];
  const when = Number(at);
  return tab !== undefined && tab !== tabId && Number.isFinite(when) && now - when >= 0 && now - when < PENDING_MS;
}

export function otherTabEnrolling(): boolean {
  try {
    return enrolledElsewhere(localStorage.getItem(ENROLL_SIGNAL), thisTab(), Date.now());
  } catch {
    return false;
  }
}

/** Says to the other tabs that this one is about to show a new QR code. */
export function markEnrolling(): void {
  try {
    localStorage.setItem(ENROLL_SIGNAL, `${thisTab()}:${Date.now()}`);
  } catch {
    // Without storage, tabs cannot coordinate; each enrollment still replaces the last.
  }
}

/** Whether a storage event's mark comes from another tab. */
export const fromOtherTab = (mark: string | null) => (mark?.split(':')[0] ?? '') !== thisTab();
