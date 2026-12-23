import { describe, expect, it } from 'vitest';
import { draftStore } from './drafts.ts';
import { draftOf } from './review-data.ts';

describe('the drafts of a QA review', () => {
  const draft = { ...draftOf(undefined), decision: 'rejected' as const, comment: 'No aplica.' };

  it('keep what is being saved whatever form shows it: one mounted again finds it on its way, as it was sent', () => {
    const store = draftStore();
    store.set('e1|finding:f1', { ...draft, saving: true, unsaved: true });
    // The form folds and unfolds: nothing of it was in the form.
    expect(store.get('e1|finding:f1')).toMatchObject({ saving: true, comment: 'No aplica.' });
    expect(store.unsaved()).toEqual(['e1|finding:f1']);
    store.set('e1|finding:f1', undefined);
    expect(store.unsaved()).toEqual([]);
  });

  it('say which cards are unsaved with the same list until that changes, and tell every change to who follows a card', () => {
    const store = draftStore();
    let told = 0;
    const stop = store.subscribe(() => (told += 1));
    store.set('e1|finding:f1', { ...draft, unsaved: true });
    const listed = store.unsaved();
    store.set('e1|finding:f1', { ...draft, comment: 'No aplica a este lote.', unsaved: true });
    // Put back as it was saved: kept in case the correction is chosen again, and not counted.
    store.set('e1|finding:f2', { ...draft, unsaved: false });
    expect(store.unsaved()).toBe(listed);
    expect(told).toBe(3);
    stop();
    store.clear();
    expect(told).toBe(3);
    expect(store.unsaved()).toEqual([]);
    expect(store.get('e1|finding:f2')).toBeUndefined();
  });
});
