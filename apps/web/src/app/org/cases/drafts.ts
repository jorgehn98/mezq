import { useSyncExternalStore } from 'react';
import type { Draft } from './review-data.ts';

/**
 * The drafts of the QA review on screen, by evaluation and target (draftKey), above the cards: folding
 * a group or a card moving in the list loses neither what was written nor that it is being saved.
 */
export function draftStore() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  // The same array until the set of unsaved cards changes: a page that reads it does not follow each key.
  let unsaved: readonly string[] = [];
  const changed = () => {
    const now = [...drafts].filter(([, d]) => d.unsaved).map(([key]) => key);
    if (now.join() !== unsaved.join()) unsaved = now;
    listeners.forEach((listener) => listener());
  };
  return {
    get: (key: string) => drafts.get(key),
    /** Keeps a draft, or forgets it. */
    set: (key: string, draft: Draft | undefined) => {
      if (draft) drafts.set(key, draft);
      else drafts.delete(key);
      changed();
    },
    clear: () => {
      drafts.clear();
      changed();
    },
    /** The keys of the cards with something not saved. */
    unsaved: () => unsaved,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
export type DraftStore = ReturnType<typeof draftStore>;

/** The draft of a card, followed. */
export const useDraft = (store: DraftStore, key: string) => useSyncExternalStore(store.subscribe, () => store.get(key));
/** The keys of the cards with something not saved, followed. */
export const useUnsavedDrafts = (store: DraftStore) => useSyncExternalStore(store.subscribe, store.unsaved);
