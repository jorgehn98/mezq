/**
 * Writes `text` into a view's one live region (DESIGN.md §9), emptied first, so the same words said
 * twice are announced twice (a region whose text does not change says nothing).
 */
export function say(region: HTMLElement | null, text: string): void {
  if (!region) return;
  region.textContent = '';
  window.setTimeout(() => {
    region.textContent = text;
  }, 100);
}
