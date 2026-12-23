import { useSyncExternalStore } from 'react';

/*
 * Light/dark theme. An explicit choice is stored; without one the system preference applies.
 * THEME_SCRIPT runs in <head> before first paint so prerendered pages never flash the wrong
 * theme; the server allows it by hash, like every inline script in the build. Only the read is
 * guarded: with storage blocked there is no explicit choice, and the system's preference applies.
 */
const STORAGE_KEY = 'mezq.theme';

export const THEME_SCRIPT = `var t;try{t=localStorage.getItem('${STORAGE_KEY}')}catch(e){}document.documentElement.classList.toggle('dark',t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches))`;

const EVENT = 'mezq:theme';

function isDark(): boolean {
  return document.documentElement.classList.contains('dark');
}

function subscribe(onChange: () => void): () => void {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const followSystem = () => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(STORAGE_KEY);
    } catch {
      // Blocked storage behaves as "no explicit choice".
    }
    if (stored !== 'light' && stored !== 'dark') document.documentElement.classList.toggle('dark', media.matches);
    onChange();
  };
  media.addEventListener('change', followSystem);
  window.addEventListener(EVENT, onChange);
  return () => {
    media.removeEventListener('change', followSystem);
    window.removeEventListener(EVENT, onChange);
  };
}

/** Whether the dark theme is active. Prerendered HTML assumes light until hydration. */
export function useIsDark(): boolean {
  return useSyncExternalStore(subscribe, isDark, () => false);
}

export function toggleTheme(): void {
  const dark = !isDark();
  document.documentElement.classList.toggle('dark', dark);
  try {
    localStorage.setItem(STORAGE_KEY, dark ? 'dark' : 'light');
  } catch {
    // The choice then lasts until reload.
  }
  window.dispatchEvent(new Event(EVENT));
}
