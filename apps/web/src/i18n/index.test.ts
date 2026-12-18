import { afterEach, describe, expect, it, vi } from 'vitest';

/** A fresh copy of the module (its session state included) over a fake localStorage. */
async function withStorage(storage: Partial<Storage>) {
  vi.resetModules();
  vi.stubGlobal('localStorage', storage);
  return import('./index.ts');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('preferred locale', () => {
  it('keeps the choice of this session when storage refuses to save it', async () => {
    // Full storage: reading still works and returns the previous choice.
    const i18n = await withStorage({
      getItem: () => 'es',
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    });
    i18n.setPreferredLocale('en');
    expect(i18n.readPreferredLocale()).toBe('en');
  });

  it('keeps the choice of this session when storage is blocked altogether', async () => {
    const blocked = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    const i18n = await withStorage({ getItem: blocked, setItem: blocked });
    expect(i18n.readPreferredLocale()).toBe('es');
    i18n.setPreferredLocale('en');
    expect(i18n.readPreferredLocale()).toBe('en');
  });

  it('follows storage once a choice is saved, including changes from other tabs', async () => {
    let stored: string | null = null;
    let full = true;
    const i18n = await withStorage({
      getItem: () => stored,
      setItem: (_key: string, value: string) => {
        if (full) throw new DOMException('quota', 'QuotaExceededError');
        stored = value;
      },
    });
    i18n.setPreferredLocale('en');
    full = false;
    i18n.setPreferredLocale('es');
    expect(i18n.readPreferredLocale()).toBe('es');
    stored = 'en'; // another tab
    expect(i18n.readPreferredLocale()).toBe('en');
  });
});

describe('plural', () => {
  it('chooses the form each language’s rules give a count, and writes the count in that language', async () => {
    const { plural } = await withStorage({ getItem: () => null, setItem: () => undefined });
    const forms = { es: { one: '{count} regla cumplida', other: '{count} reglas cumplidas' }, en: { one: '{count} rule met', other: '{count} rules met' } };
    expect([0, 1, 2, 1000].map((n) => plural('es', forms.es, n))).toEqual(['0 reglas cumplidas', '1 regla cumplida', '2 reglas cumplidas', '1000 reglas cumplidas']);
    expect([0, 1, 2, 1000].map((n) => plural('en', forms.en, n))).toEqual(['0 rules met', '1 rule met', '2 rules met', '1,000 rules met']);
  });
});
