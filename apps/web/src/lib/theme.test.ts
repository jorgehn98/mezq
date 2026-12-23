import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { THEME_SCRIPT } from './theme.ts';

/** Runs the head script as the browser does, with the stored choice (or blocked storage) and the system's preference. */
function themeWith(getItem: () => string | null, systemDark: boolean): boolean | undefined {
  let dark: boolean | undefined;
  runInNewContext(THEME_SCRIPT, {
    localStorage: { getItem },
    matchMedia: () => ({ matches: systemDark }),
    document: { documentElement: { classList: { toggle: (_name: string, on: boolean) => (dark = on) } } },
  });
  return dark;
}
const blocked = () => {
  throw new DOMException('denied', 'SecurityError');
};

describe('the theme before the first paint', () => {
  it('follows the system without a choice, also when storage is blocked', () => {
    expect(themeWith(() => null, true)).toBe(true);
    expect(themeWith(blocked, true)).toBe(true);
    expect(themeWith(blocked, false)).toBe(false);
  });

  it('keeps an explicit choice whatever the system prefers', () => {
    expect(themeWith(() => 'light', true)).toBe(false);
    expect(themeWith(() => 'dark', false)).toBe(true);
  });
});
