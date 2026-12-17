import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The contrast rules of DESIGN.md, measured on tokens.css (WCAG 2.2 relative luminance). This
// test reads sources only; it lives with the build checks because both guard what the user sees.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../src/styles/tokens.css');

function tokens(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const block = css.slice(start, css.indexOf('}', start));
  const values: Record<string, string> = {};
  for (const [, name, hex] of block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/g)) if (name && hex) values[name] = hex;
  return values;
}
const light = tokens(':root');
const themes = { light, dark: { ...light, ...tokens('.dark') } };

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}
function contrast(a: string | undefined, b: string | undefined): number {
  if (!a || !b) throw new Error('missing token');
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

const TEXT: [string, string][] = [
  ['foreground', 'background'],
  ['card-foreground', 'card'],
  ['popover-foreground', 'popover'],
  ['muted-foreground', 'muted'],
  ['muted-foreground', 'background'],
  ['primary-foreground', 'primary'],
  ['secondary-foreground', 'secondary'],
  ['accent-foreground', 'accent'],
  ['link', 'background'],
  ['brand-foreground', 'background'],
  ...['success', 'warning', 'danger', 'info', 'neutral'].map((s): [string, string] => [s, `${s}-surface`]),
];
// Control outlines and the focus indicator against every surface they sit on.
const NON_TEXT: [string, string][] = [
  ['input', 'background'],
  ['input', 'card'],
  ['input', 'popover'],
  ...['background', 'card', 'popover', 'accent'].map((s): [string, string] => ['ring', s]),
];

describe.each(Object.entries(themes))('%s theme', (_name, t) => {
  it.each(TEXT)('%s on %s reaches 4.5:1', (fg, bg) => {
    expect(contrast(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5);
  });

  it.each(NON_TEXT)('%s against %s reaches 3:1', (fg, bg) => {
    expect(contrast(t[fg], t[bg])).toBeGreaterThanOrEqual(3);
  });
});

/** `over` at `alpha` laid on `under`, as `bg-x/NN` paints it. */
function mix(over: string | undefined, under: string | undefined, alpha: number): string {
  if (!over || !under) throw new Error('missing token');
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => Math.round(alpha * channel(over, i) + (1 - alpha) * channel(under, i)).toString(16).padStart(2, '0')).join('')}`;
}

// The destructive button (Revoke, Suspend, Remove) is destructive text on a destructive tint: 10%
// in light, 20% in dark (button.tsx), laid on the card or the canvas.
describe.each([
  ['light', themes.light, 0.1],
  ['dark', themes.dark, 0.2],
] as const)('%s destructive button', (_name, t, alpha) => {
  it.each(['card', 'background', 'popover'])('reads at 4.5:1 on %s', (surface) => {
    expect(contrast(t.destructive, mix(t.destructive, t[surface], alpha))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('components keep the measured tokens', () => {
  it('the destructive button keeps the tints measured above', () => {
    const button = read('../src/components/ui/button.tsx');
    expect(button).toContain('bg-destructive/10 text-destructive');
    expect(button).toContain('dark:bg-destructive/20');
  });

  it('control borders use the input token at full strength', () => {
    expect(read('../src/components/ui/button.tsx')).not.toMatch(/border-input\/\d/);
  });

  it('every focusable menu option shows a solid focus ring, not only a tint', () => {
    const menu = read('../src/components/ui/dropdown-menu.tsx');
    const options = [...menu.matchAll(/"[^"]*focus:bg-accent[^"]*"/g)].map((m) => m[0]);
    expect(options).toHaveLength(4);
    for (const option of options) {
      expect(option).toContain('focus-visible:outline-solid');
      expect(option).toContain('focus-visible:outline-2');
      expect(option).toContain('focus-visible:outline-ring');
    }
  });
});
